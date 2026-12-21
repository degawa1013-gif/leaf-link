// 試験が使う場所。開発用（tools/muse: app/ にページ）と公開用（leaf-link: 一番上にページ）の両方で動くようにする
'use strict';
const fs = require('fs');
const path = require('path');
const ROOT = path.join(__dirname, '..');
const APP = fs.existsSync(path.join(ROOT, 'app', 'index.html')) ? path.join(ROOT, 'app') : ROOT;
module.exports = { ROOT, APP, FIXTURES: path.join(ROOT, 'fixtures'), GAS: path.join(ROOT, 'gas') };
