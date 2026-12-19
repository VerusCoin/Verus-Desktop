"use strict";

// Lets node --test require the TypeScript routes directly, compiled with the
// project's tsconfig.json settings, instead of testing a stale out/ build.
const fs = require("fs");
const path = require("path");
const ts = require("typescript");

const configPath = path.join(__dirname, "..", "tsconfig.json");
const { config } = ts.readConfigFile(configPath, ts.sys.readFile);
const { options } = ts.parseJsonConfigFileContent(config, ts.sys, path.dirname(configPath));

require.extensions[".ts"] = (module, filename) => {
  const { outputText } = ts.transpileModule(fs.readFileSync(filename, "utf8"), {
    compilerOptions: { ...options, sourceMap: false, inlineSourceMap: true },
    fileName: filename,
  });
  module._compile(outputText, filename);
};
