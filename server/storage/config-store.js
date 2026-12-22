'use strict';

const fs = require('fs');
const path = require('path');
const { HttpError } = require('../security');
const { writePrivateFileAtomic } = require('./atomic-file');

function createConfigStore({ easyMcpHome }) {
  const configFile = path.join(easyMcpHome, 'config.json');

  function loadConfig() {
    try {
      const parsed = JSON.parse(fs.readFileSync(configFile, 'utf8'));
      return parsed && typeof parsed === 'object' && !Array.isArray(parsed) ? parsed : {};
    } catch {
      return {};
    }
  }

  function saveConfig(patch) {
    try {
      const next = { ...loadConfig(), ...(patch && typeof patch === 'object' ? patch : {}) };
      writePrivateFileAtomic(configFile, JSON.stringify(next, null, 2) + '\n');
    } catch (err) {
      throw new HttpError(500, `Failed to save config: ${err?.message || 'write error'}`);
    }
  }

  return {
    configFile,
    loadConfig,
    saveConfig
  };
}

module.exports = {
  createConfigStore
};
