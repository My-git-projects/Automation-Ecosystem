import { chromium } from 'playwright';
const html = 'file:///D:/Automation-Ecosystem-clean/output/android-qa-report/QA-REPORT.html';
const browser = await chromium.launch();
const page = await browser.newPage();
await page.goto(html, { waitUntil: 'networkidle' });
await page.pdf({
  path: 'D:/Automation-Ecosystem-clean/output/android-qa-report/Home-Server-Android-QA-Report.pdf',
  format: 'A4', printBackground: true,
  margin: { top: '12mm', bottom: '12mm', left: '10mm', right: '10mm' },
});
await browser.close();
console.log('PDF_OK');
