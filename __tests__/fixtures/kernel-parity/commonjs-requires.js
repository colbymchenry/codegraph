'use strict';
// Every shape of commonJsRequireRefs: a require with a literal local
// specifier is the file's import of the module; a package, a member's or a
// property's require, a template with a hole, and one in a comment are not.
const app = require('./application');
const req = require("./request"), res = require(`./response`);
const { mixin } = require( '../utils/mixin' );
const conf = require
  ('../config');
const alias = require('@/lib/alias');
const home = require('~/home');
const internal = require('#internal/thing');
const rooted = require('/abs/rooted');
const again = require('./application');
const pkg = require('express');
const scoped = require('@scope/pkg');
const deep = require('lodash/fp');
const member = loader.require('./member');
const dollar = $require('./dollar');
const resolved = require.resolve('./resolved');
const holed = require(`./views/${name}`);
// const commented = require('./in-a-line-comment');
/* const blocked = require('./in-a-block-comment'); */
const quoted = "require('./in-a-string')";
const spaced = require(' ./spaced ');
const dots = [require('.'), require('..'), require('...')];

function lazy() {
  return require('./lazy');
}

module.exports = function createApplication() {
  const out = mixin(app, req, res);
  return out(conf, alias, home, internal, rooted, again, pkg, scoped, deep, member, dollar, resolved, holed, quoted, spaced, dots, lazy);
};
