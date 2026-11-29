import { createHash } from 'node:crypto';
import { readFileSync, writeFileSync } from 'node:fs';
import { createRequire } from 'node:module';
import { dirname, join } from 'node:path';

const require = createRequire(import.meta.url);
const packageFile = require.resolve('busboy/package.json');
if (JSON.parse(readFileSync(packageFile, 'utf8')).version !== '1.6.0') {
  throw new Error('The CRM multipart patch requires busboy 1.6.0');
}

const checksums = {
  'lib/index.js': ['68b02752427ebe8bd96212a86f64e032ffcee4443d5bfe9b2d1b1d84980e7e39', '73526acd5f0893ac31412419e02350869fe6bc990c4d75a06e06fd155ada0b43'],
  'lib/utils.js': ['32df95b2d52d7f1c3f7afe9ebd03ca4780b418c17b7bb540548167f2ac14f975', 'a4f2c897aff37b083a856949620553433b60534171ded035646072d65915dc43'],
  'lib/types/multipart.js': ['ed88b51e44c230f124163a75ee87cba322584a2f0360eafc7b38727a33ec9268', 'b595458379943a500492c881ff8ecf6f6982803994062ea05cac8cacdf9da97a'],
};

function sha256(data) {
  return createHash('sha256').update(data).digest('hex');
}

function replaceOnce(source, before, after) {
  const start = source.indexOf(before);
  if (start < 0 || source.indexOf(before, start + before.length) >= 0) {
    throw new Error('The CRM multipart patch anchor does not match');
  }
  return source.slice(0, start) + after + source.slice(start + before.length);
}

const duplicateParameterCheck = (functionName) => [
  '    if (params[name] === undefined)\n      params[name] = value;\n  }\n\n  return params;\n}\n\nfunction ' + functionName,
  '    if (params[name] === undefined)\n      params[name] = value;\n    else if (strict)\n      return;\n  }\n\n  return params;\n}\n\nfunction ' + functionName,
];

const changes = {
  'lib/index.js': [
    ["parseContentType(headers['content-type'])", "parseContentType(headers['content-type'], cfg.strictSetupUtf8 === true)"],
    ['      preservePath: false,', '      preservePath: false,\n      strictSetupUtf8: cfg.strictSetupUtf8 === true,'],
  ],
  'lib/utils.js': [
    ['function parseContentType(str)', 'function parseContentType(str, strict)'],
    ['if (parseContentTypeParams(str, i, params) === undefined)', 'if (parseContentTypeParams(str, i, params, strict) === undefined)'],
    ['function parseContentTypeParams(str, i, params)', 'function parseContentTypeParams(str, i, params, strict)'],
    duplicateParameterCheck('parseDisposition'),
    ['function parseDisposition(str, defDecoder)', 'function parseDisposition(str, defDecoder, strict)'],
    ['parseDispositionParams(str, i, params, defDecoder) === undefined', 'parseDispositionParams(str, i, params, defDecoder, strict) === undefined'],
    ['function parseDispositionParams(str, i, params, defDecoder)', 'function parseDispositionParams(str, i, params, defDecoder, strict)'],
    duplicateParameterCheck('getDecoder'),
  ],
  'lib/types/multipart.js': [
    ["const { Readable, Writable } = require('stream');", "const { Readable, Writable } = require('stream');\nconst { TextDecoder } = require('node:util');"],
    ['this.cb(header);', 'this.cb(header, pairCount);'],
    ['              const header = this.header;\n              this.reset();', '              const header = this.header;\n              const pairCount = this.pairCount;\n              this.reset();'],
    ['    const preservePath = cfg.preservePath;', `    const preservePath = cfg.preservePath;
    const strict = cfg.strictSetupUtf8;
    const decoder = strict && new TextDecoder('utf-8', { fatal: true, ignoreBOM: true });
    let strictFailed = false;
    const failStrict = (code) => {
      strictFailed = true;
      this.destroy(Object.assign(new Error(code), { code }));
    };`],
    ['const hparser = new HeaderParser((header) => {', `const hparser = new HeaderParser((header, pairCount) => {`],
    ['      let filename;\n      if (!header[\'content-disposition\']) {', `      if (strict && (pairCount >= MAX_HEADER_PAIRS ||
          Object.values(header).some(values => values.length !== 1) ||
          header['content-transfer-encoding']))
        return failStrict('multipart_header');

      let filename;
      if (!header['content-disposition']) {
        if (strict) return failStrict('multipart_header');`],
    ['                                    paramDecoder);', '                                    paramDecoder, strict);'],
    ["      if (!disp || disp.type !== 'form-data') {", `      if (!disp || disp.type !== 'form-data') {
        if (strict) return failStrict('multipart_header');`],
    ['      if (disp.params) {', `      if (strict && (!disp.params?.name || disp.params['name*'] !== undefined ||
          (disp.params.filename !== undefined && disp.params['filename*'] !== undefined)))
        return failStrict('multipart_header');

      if (disp.params) {`],
    ["      if (header['content-type']) {\n        const conType = parseContentType(header['content-type'][0]);", `      let conType;
      if (header['content-type']) {
        conType = parseContentType(header['content-type'][0], strict);
        if (strict && !conType) return failStrict('multipart_header');`],
    ['        // Non-file\n', `        // Non-file
        if (strict && (partType !== 'text/plain' || (conType &&
            Object.keys(conType.params).some(name => name !== 'charset' || conType.params[name].toLowerCase() !== 'utf-8'))))
          return failStrict('multipart_header');
`],
    ['    const ssCb = (isMatch, data, start, end, isDataSafe) => {', '    const ssCb = (isMatch, data, start, end, isDataSafe) => {\n      if (strictFailed) return;'],
    ['          const ret = this._hparser.push(data, start, end);', '          const ret = this._hparser.push(data, start, end);\n          if (strictFailed) return;'],
    ['        } else if (field !== undefined) {\n          let data;\n          switch (field.length) {', `        } else if (field !== undefined) {
          let data;
          if (strict) {
            if (partTruncated) return failStrict('multipart_size');
            try {
              data = decoder.decode(Buffer.concat(field, fieldSize));
            } catch {
              return failStrict('multipart_utf8');
            }
          } else switch (field.length) {`],
  ],
};

const updates = [];
for (const [file, patches] of Object.entries(changes)) {
  const path = join(dirname(packageFile), file);
  const original = readFileSync(path);
  const [expectedOriginal, expectedPatched] = checksums[file];
  const actual = sha256(original);
  if (actual === expectedPatched) continue;
  if (actual !== expectedOriginal) throw new Error(`Unexpected Busboy checksum for ${file}`);
  const patched = patches.reduce((source, [before, after]) => replaceOnce(source, before, after), original.toString('utf8'));
  if (sha256(patched) !== expectedPatched) throw new Error(`Unexpected patched checksum for ${file}`);
  updates.push([path, patched]);
}

for (const [path, content] of updates) writeFileSync(path, content);
