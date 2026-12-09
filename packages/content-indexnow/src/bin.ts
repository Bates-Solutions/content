#!/usr/bin/env node
import { readFile } from 'node:fs/promises';
import { main } from './cli.js';

process.exitCode = await main({
  argv: process.argv.slice(2),
  env: process.env,
  fetch,
  readFile: (file) => readFile(file, 'utf8'),
  out: (line) => {
    console.log(line);
  },
});
