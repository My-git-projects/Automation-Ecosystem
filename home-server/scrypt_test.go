package main

import "testing"

// Vectors generated with Node.js crypto.scryptSync (the Command Center's
// auth.js uses the same defaults), so Go <-> Node hash compatibility is
// pinned exactly, not approximately.
func TestScryptRFC7914Vector(t *testing.T) {
	dk, err := scryptKey([]byte(""), []byte(""), 16, 1, 1, 64)
	if err != nil {
		t.Fatal(err)
	}
	want := "77d6576238657b203b19ca42c18a0497f16b4844e3074ae8dfdffa3fede21442fcd0069ded0948f8326a753a0fc81f17e8d3e0fb2e0d3628cf35e20c38d18906"
	if got := hexEncode(dk); got != want {
		t.Fatalf("RFC7914 vector mismatch:\n got %s\nwant %s", got, want)
	}
}

func TestScryptNodeDefaultsVector(t *testing.T) {
	salt := "00112233445566778899aabbccddeeff" // passed as string bytes, as auth.js does
	want := "c77cdeea0b17196ade2b4dea444a2852b7662e96f862832261fc35381f071087a24abc4cc2aab09644ba754ad9dd913c4ea12bc8d88c8f1ad6cf6b96e4ca0017"
	if !verifyPassword("Correct1!", salt, want) {
		t.Fatal("Go scrypt must verify a Node-generated hash")
	}
	if verifyPassword("Correct2!", salt, want) {
		t.Fatal("wrong password must not verify")
	}
	dk, err := scryptKey([]byte("Correct1!"), []byte(salt), 16384, 8, 1, 64)
	if err != nil {
		t.Fatal(err)
	}
	if hexEncode(dk) != want {
		t.Fatalf("derived key mismatch:\n got %s\nwant %s", hexEncode(dk), want)
	}
}

func TestValidateRules(t *testing.T) {
	if _, err := validateUsername("adm"); err == nil {
		t.Fatal("short username must fail")
	}
	if _, err := validateUsername("has space"); err == nil {
		t.Fatal("username with space must fail")
	}
	if _, err := validateUsername("gooduser"); err != nil {
		t.Fatalf("valid username rejected: %v", err)
	}
	for _, tc := range []struct {
		pw string
		ok bool
	}{
		{"Abcdef1!x9", true},
		{"abc123", false}, // no special
		{"Abc!xy", false}, // no digit
		{"Ab1!", false},   // too short
		{"Abc1;x", false}, // semicolon not in allowlist
		{"Abc1-x", false}, // dash not in allowlist
		{"Abc1 x", false}, // space excluded
		{"Pass1!word", true},
	} {
		err := validatePassword(tc.pw)
		if tc.ok && err != nil {
			t.Errorf("%q should be valid: %v", tc.pw, err)
		}
		if !tc.ok && err == nil {
			t.Errorf("%q should be rejected", tc.pw)
		}
	}
}
