package main

// scrypt (RFC 7914) implemented on stdlib crypto/hmac + sha256 so the
// binary has zero external dependencies and cross-compiles to linux/386.
// Compatible with Node crypto.scryptSync(password, salt, 64) defaults
// (N=16384, r=8, p=1) used by dashboard/phase3/server/auth.js — verified
// against a Node-generated vector in scrypt_test.go.

import (
	"crypto/hmac"
	"crypto/sha256"
	"encoding/binary"
	"errors"
	"hash"
	"math/bits"
)

func pbkdf2SHA256(password, salt []byte, iter, keyLen int, h func() hash.Hash) []byte {
	prf := hmac.New(h, password)
	hashLen := prf.Size()
	numBlocks := (keyLen + hashLen - 1) / hashLen
	var dk []byte
	for block := 1; block <= numBlocks; block++ {
		prf.Reset()
		prf.Write(salt)
		var buf [4]byte
		binary.BigEndian.PutUint32(buf[:], uint32(block))
		prf.Write(buf[:])
		u := prf.Sum(nil)
		t := make([]byte, len(u))
		copy(t, u)
		for n := 1; n < iter; n++ {
			prf.Reset()
			prf.Write(u)
			u = prf.Sum(nil)
			for x := range t {
				t[x] ^= u[x]
			}
		}
		dk = append(dk, t...)
	}
	return dk[:keyLen]
}

func salsaCore(b *[64]byte) {
	var x [16]uint32
	for i := 0; i < 16; i++ {
		x[i] = binary.LittleEndian.Uint32(b[i*4:])
	}
	orig := x
	rot := bits.RotateLeft32
	for round := 0; round < 8; round += 2 {
		// column rounds
		x[4] ^= rot(x[0]+x[12], 7)
		x[8] ^= rot(x[4]+x[0], 9)
		x[12] ^= rot(x[8]+x[4], 13)
		x[0] ^= rot(x[12]+x[8], 18)
		x[9] ^= rot(x[5]+x[1], 7)
		x[13] ^= rot(x[9]+x[5], 9)
		x[1] ^= rot(x[13]+x[9], 13)
		x[5] ^= rot(x[1]+x[13], 18)
		x[14] ^= rot(x[10]+x[6], 7)
		x[2] ^= rot(x[14]+x[10], 9)
		x[6] ^= rot(x[2]+x[14], 13)
		x[10] ^= rot(x[6]+x[2], 18)
		x[3] ^= rot(x[15]+x[11], 7)
		x[7] ^= rot(x[3]+x[15], 9)
		x[11] ^= rot(x[7]+x[3], 13)
		x[15] ^= rot(x[11]+x[7], 18)
		// row rounds
		x[1] ^= rot(x[0]+x[3], 7)
		x[2] ^= rot(x[1]+x[0], 9)
		x[3] ^= rot(x[2]+x[1], 13)
		x[0] ^= rot(x[3]+x[2], 18)
		x[6] ^= rot(x[5]+x[4], 7)
		x[7] ^= rot(x[6]+x[5], 9)
		x[4] ^= rot(x[7]+x[6], 13)
		x[5] ^= rot(x[4]+x[7], 18)
		x[11] ^= rot(x[10]+x[9], 7)
		x[8] ^= rot(x[11]+x[10], 9)
		x[9] ^= rot(x[8]+x[11], 13)
		x[10] ^= rot(x[9]+x[8], 18)
		x[12] ^= rot(x[15]+x[14], 7)
		x[13] ^= rot(x[12]+x[15], 9)
		x[14] ^= rot(x[13]+x[12], 13)
		x[15] ^= rot(x[14]+x[13], 18)
	}
	for i := 0; i < 16; i++ {
		binary.LittleEndian.PutUint32(b[i*4:], x[i]+orig[i])
	}
}

// blockMix is RFC 7914 section 4. b has 2*r blocks of 64 bytes.
func blockMix(b []byte, r int) []byte {
	var x [64]byte
	copy(x[:], b[(2*r-1)*64:])
	y := make([]byte, len(b))
	for i := 0; i < 2*r; i++ {
		for j := 0; j < 64; j++ {
			x[j] ^= b[i*64+j]
		}
		salsaCore(&x)
		copy(y[i*64:], x[:])
	}
	out := make([]byte, len(b))
	for i := 0; i < r; i++ {
		copy(out[i*64:(i+1)*64], y[(2*i)*64:(2*i+1)*64])
		copy(out[(r+i)*64:(r+i+1)*64], y[(2*i+1)*64:(2*i+2)*64])
	}
	return out
}

func integerify(b []byte, r int) uint64 {
	last := b[(2*r-1)*64:]
	return binary.LittleEndian.Uint64(last[:8])
}

func romix(b []byte, n, r int) []byte {
	v := make([]byte, 0, n*len(b))
	x := make([]byte, len(b))
	copy(x, b)
	for i := 0; i < n; i++ {
		v = append(v, x...)
		x = blockMix(x, r)
	}
	for i := 0; i < n; i++ {
		j := int(integerify(x, r) % uint64(n))
		for k := range x {
			x[k] ^= v[j*len(b)+k]
		}
		x = blockMix(x, r)
	}
	return x
}

var errInvalidScryptParams = errors.New("scrypt: invalid parameters")

func scryptKey(password, salt []byte, n, r, p, keyLen int) ([]byte, error) {
	if n <= 1 || n&(n-1) != 0 || r < 1 || p < 1 {
		return nil, errInvalidScryptParams
	}
	b := pbkdf2SHA256(password, salt, 1, p*128*r, sha256.New)
	for i := 0; i < p; i++ {
		part := romix(b[i*128*r:(i+1)*128*r], n, r)
		copy(b[i*128*r:], part)
	}
	return pbkdf2SHA256(password, b, 1, keyLen, sha256.New), nil
}

const (
	scryptN    = 16384
	scryptR    = 8
	scryptP    = 1
	scryptLen  = 64
	errBadHash = "scrypt: derived key mismatch"
)

func hashPassword(password string) (saltHex string, hashHex string, err error) {
	salt := make([]byte, 16)
	if _, err := randRead(salt); err != nil {
		return "", "", err
	}
	saltHex = hexEncode(salt)
	dk, err := scryptKey([]byte(password), []byte(saltHex), scryptN, scryptR, scryptP, scryptLen)
	if err != nil {
		return "", "", err
	}
	return saltHex, hexEncode(dk), nil
}

func verifyPassword(password, saltHex, expectedHex string) bool {
	dk, err := scryptKey([]byte(password), []byte(saltHex), scryptN, scryptR, scryptP, scryptLen)
	if err != nil {
		return false
	}
	expected, err := hexDecode(expectedHex)
	if err != nil || len(expected) != len(dk) {
		return false
	}
	return subtleCompare(dk, expected)
}
