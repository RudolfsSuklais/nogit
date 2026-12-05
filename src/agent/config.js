'use strict';
const fs = require('fs');
const path = require('path');

const KOPA_DIR = '.kopa';
const CONFIG_FILE = 'config.json';

function configPath(root) {
  return path.join(root, KOPA_DIR, CONFIG_FILE);
}

function readConfig(root) {
  try {
    return JSON.parse(fs.readFileSync(configPath(root), 'utf8'));
  } catch (_) {
    return null;
  }
}

function writeConfig(root, cfg) {
  fs.mkdirSync(path.join(root, KOPA_DIR), { recursive: true });
  fs.writeFileSync(configPath(root), JSON.stringify(cfg, null, 2) + '\n');
}

// Walk up from dir to find a folder containing .kopa/config.json.
function findRoot(dir) {
  let cur = path.resolve(dir || process.cwd());
  for (;;) {
    if (fs.existsSync(configPath(cur))) return cur;
    const up = path.dirname(cur);
    if (up === cur) return null;
    cur = up;
  }
}

function userError(msg) {
  const e = new Error(msg);
  e.userFacing = true;
  return e;
}

function httpBase(hub) {
  return String(hub).replace(/\/+$/, '');
}

module.exports = { KOPA_DIR, readConfig, writeConfig, findRoot, configPath, httpBase, userError };
