import { writeMorningReport } from '../report/morning-report.js';

const { markdownPath, htmlPath } = writeMorningReport(process.cwd());
console.log(`morning report: ${markdownPath}`);
console.log(`html: ${htmlPath}`);
