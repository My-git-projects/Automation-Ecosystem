#!/usr/bin/env node
'use strict';
/**
 * Creates a template master credential workbook with dummy values:
 *   Index tab + one tab per project in ecosystem.config.json.
 * Refuses to overwrite an existing workbook unless --force is passed.
 */
const fs = require('fs');
const path = require('path');
const ExcelJS = require('exceljs');
const { loadConfig } = require('../src/config');
const { ensureDir } = require('../src/lib/fs-safe');
const { _internals } = require('../src/credential-sync');
const { projectAllowed } = require('../src/environment');

const cfg = loadConfig(process.env.ECOSYSTEM_CONFIG || path.resolve(__dirname, '..', 'ecosystem.config.json'));
const target = cfg.paths.credentialWorkbook;
const force = process.argv.includes('--force');

if (fs.existsSync(target) && !force) {
  console.log(`Workbook already exists: ${target}\nUse --force to overwrite it (a copy is NOT made).`);
  process.exit(0);
}

const HEADERS = ['Role', 'Base URL', 'Username', 'Baseline Password', 'Dynamic Password', 'Active Password', 'Last Changed At', 'Changed By', 'Rotation Count', 'Notes'];
const headerStyle = (row) => {
  row.font = { bold: true, color: { argb: 'FFFFFFFF' } };
  row.fill = { type: 'pattern', pattern: 'solid', fgColor: { argb: 'FF1B2A41' } };
};

(async () => {
  const wb = new ExcelJS.Workbook();
  const environment = wb.addWorksheet('_Environment');
  environment.state = 'veryHidden';
  environment.getCell('A1').value = 'Environment';
  environment.getCell('B1').value = cfg.environment.name;
  environment.getCell('A2').value = 'Data scope';
  environment.getCell('B2').value = cfg.environment.dataScope;
  const index = wb.addWorksheet('Index', { views: [{ state: 'frozen', ySplit: 1 }] });
  index.columns = [
    { header: 'Project ID', key: 'id', width: 18 },
    { header: 'Sheet', key: 'sheet', width: 18 },
    { header: 'Description', key: 'desc', width: 44 },
    { header: 'Enabled', key: 'enabled', width: 10 },
  ];
  headerStyle(index.getRow(1));

  for (const project of cfg.projects.filter((p) => projectAllowed(p, cfg.environment))) {
    const sheetName = (project.credentialSheet || project.id).slice(0, 31); // Excel tab name limit
    index.addRow({ id: project.id, sheet: sheetName, desc: project.name, enabled: 'yes' });

    const ws = wb.addWorksheet(sheetName, { views: [{ state: 'frozen', ySplit: 1 }] });
    ws.columns = HEADERS.map((h) => ({ header: h, width: h.includes('URL') ? 32 : h === 'Notes' ? 36 : 20 }));
    headerStyle(ws.getRow(1));
    const cols = _internals.headerMap(ws);

    const roles = ['default', 'admin'];
    roles.forEach((role, i) => {
      const r = i + 2;
      const row = ws.getRow(r);
      row.values = [role, '', '', '', '', null, '', '', 0, cfg.environment.name === 'prod' ? 'Add only production-approved account values.' : 'Add local QA account values here; do not use production credentials'];
      row.getCell(cols['active password']).value = { formula: _internals.activeFormula(cols, r), result: '' };
      row.commit();
    });
    // Visual hint: active column is computed.
    ws.getColumn(cols['active password']).fill = { type: 'pattern', pattern: 'solid', fgColor: { argb: 'FFEFF3F8' } };
    ws.getRow(1).getCell(cols['active password']).fill = { type: 'pattern', pattern: 'solid', fgColor: { argb: 'FF1B2A41' } };
  }

  ensureDir(path.dirname(target));
  await wb.xlsx.writeFile(target);
  console.log(`Sample credential workbook written: ${target}`);
})().catch((err) => {
  console.error(err.message);
  process.exit(1);
});
