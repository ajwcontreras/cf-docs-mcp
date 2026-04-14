#!/usr/bin/env node
import { readFileSync } from 'fs';
import { join } from 'path';
import { homedir } from 'os';

// Load API key from ~/.cf-docs/.env if not already set
if (!process.env.OPENAI_API_KEY) {
  try {
    const envFile = readFileSync(join(homedir(), '.cf-docs', '.env'), 'utf-8');
    for (const line of envFile.split('\n')) {
      const m = line.match(/^(\w+)=(.+)$/);
      if (m) process.env[m[1]] = m[2].trim();
    }
  } catch {}
}

import { createCLI } from '../src/cli.mjs';
createCLI();
