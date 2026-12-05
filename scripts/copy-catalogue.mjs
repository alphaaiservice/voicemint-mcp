// Copies the tool catalogue next to the compiled code (dist/catalogue.json).
import { copyFileSync, mkdirSync } from 'node:fs';

mkdirSync(new URL('../dist/', import.meta.url), { recursive: true });
copyFileSync(new URL('../src/catalogue.json', import.meta.url), new URL('../dist/catalogue.json', import.meta.url));
