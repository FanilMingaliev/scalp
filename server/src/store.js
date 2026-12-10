import fs from 'node:fs';
import path from 'node:path';
import { DATA_DIR } from './config.js';

// Хранилище в JSON-файле с отложенной записью
export class JsonStore {
  constructor(name, defaults) {
    this.file = path.join(DATA_DIR, `${name}.json`);
    this.data = defaults;
    try { this.data = { ...defaults, ...JSON.parse(fs.readFileSync(this.file, 'utf8')) }; } catch { /* новый файл */ }
    this._timer = null;
  }
  save() {
    clearTimeout(this._timer);
    this._timer = setTimeout(() => this.flush(), 500);
  }
  flush() {
    const tmp = this.file + '.tmp';
    fs.writeFileSync(tmp, JSON.stringify(this.data, null, 1));
    fs.renameSync(tmp, this.file);
  }
}
