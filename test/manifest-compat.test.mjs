import test from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';

const manifest = JSON.parse(readFileSync(new URL('../package.json', import.meta.url), 'utf8'));

const CORE_PEERS = [
  '@deepseek-ai/dsh-llm',
  '@deepseek-ai/dsh-llm-pi-ai',
  '@deepseek-ai/dsh-credentials',
  '@deepseek-ai/dsh-launch-environment',
  '@deepseek-ai/dsh-typert-protocol'
];
const CORE_MINIMUM = '>=0.2.3-alpha.2';
const CORE_PEER_RANGE = '>=0.2.3-alpha.2 || >=0.3.0-alpha.1 || >=0.4.0-alpha.1';
const PI_AI_RANGE = '>=1.1.0 <2.0.0';

function parse(version) {
  const [core, pre] = String(version).split('-');
  return { tuple: core.split('.').map(Number), pre: pre ?? null };
}

function compare(a, b) {
  for (let i = 0; i < 3; i += 1) if (a.tuple[i] !== b.tuple[i]) return a.tuple[i] < b.tuple[i] ? -1 : 1;
  if (a.pre === b.pre) return 0;
  if (a.pre === null) return 1;
  if (b.pre === null) return -1;
  return a.pre < b.pre ? -1 : 1;
}

function comparator(raw) {
  const match = /^(>=|<=|>|<|=|\^|~)?(.+)$/.exec(raw);
  return { op: match[1] || '=', version: parse(match[2]) };
}

// 展开 ^ / ~ 前缀，只覆盖本插件声明的 0.x 版本写法（^0.2.3-alpha.2 → >=0.2.3-alpha.2 <0.3.0）。
function expand(comparators) {
  const out = [];
  for (const part of comparators) {
    if (part.op === '^') {
      const { tuple } = part.version;
      const upper = tuple[0] === 0
        ? `${tuple[0]}.${tuple[1] + 1}.0`
        : `${tuple[0] + 1}.0.0`;
      out.push({ op: '>=', version: part.version }, { op: '<', version: parse(upper) });
    } else if (part.op === '~') {
      const { tuple } = part.version;
      out.push({ op: '>=', version: part.version }, { op: '<', version: parse(`${tuple[0]}.${tuple[1] + 1}.0`) });
    } else {
      out.push(part);
    }
  }
  return out;
}

function satisfies(version, range, { includePrerelease = false } = {}) {
  const candidate = parse(version);
  return range.split('||').some((clause) => {
    const parts = expand(clause.trim().split(/\s+/).map(comparator));
    if (
      !includePrerelease &&
      candidate.pre !== null &&
      !parts.some((part) => part.version.pre !== null && part.version.tuple.every((n, i) => n === candidate.tuple[i]))
    ) {
      return false;
    }
    return parts.every((part) => {
      const cmp = compare(candidate, part.version);
      switch (part.op) {
        case '>=': return cmp >= 0;
        case '>': return cmp > 0;
        case '<': return cmp < 0;
        case '<=': return cmp <= 0;
        default: return cmp === 0;
      }
    });
  });
}

test('DSH host gate is minimum-only; npm peers also accept published prereleases', () => {
  assert.equal(manifest.engines?.dsh, CORE_MINIMUM);
  for (const name of CORE_PEERS) {
    assert.equal(manifest.peerDependencies[name], CORE_PEER_RANGE, name);
  }
  for (const version of ['0.2.3-alpha.2', '0.2.3-rc.1', '0.2.3', '0.2.9', '0.3.0-alpha.1', '0.3.0-rc.5', '0.3.0', '0.3.1', '0.4.0-alpha.1', '0.4.0', '0.5.0-alpha.1', '1.0.0']) {
    assert.ok(satisfies(version, CORE_MINIMUM, { includePrerelease: true }), version);
  }
  for (const version of ['0.2.2-rc.5', '0.2.3-alpha.1']) {
    assert.ok(!satisfies(version, CORE_MINIMUM, { includePrerelease: true }), version);
  }
  for (const version of ['0.2.3-alpha.2', '0.3.0-rc.5', '0.4.0-alpha.1', '1.0.0']) {
    assert.ok(satisfies(version, CORE_PEER_RANGE), version);
  }
  // npm's default SemVer excludes new prerelease tuples. DSH's resolver instead
  // uses includePrerelease:true; its hoisted profile disables autoInstallPeers.
  assert.ok(!satisfies('0.5.0-alpha.1', CORE_PEER_RANGE));
  assert.ok(!satisfies('0.2.2-rc.5', CORE_PEER_RANGE));
});

test('cordis, schemastery, and pi-ai peerDependencies match current DSH runtime', () => {
  assert.equal(manifest.peerDependencies['@earendil-works/pi-ai'], PI_AI_RANGE);
  assert.ok(satisfies('1.1.0', PI_AI_RANGE));
  assert.ok(satisfies('1.4.0', PI_AI_RANGE));
  assert.ok(satisfies('1.5.0', PI_AI_RANGE));
  assert.ok(satisfies('1.9.0', PI_AI_RANGE));
  assert.ok(!satisfies('2.0.0', PI_AI_RANGE));
  const cordis = manifest.peerDependencies['@deepseek-ai/cordis'];
  const schemastery = manifest.peerDependencies['@deepseek-ai/schemastery'];
  assert.ok(satisfies('4.0.5', cordis));
  assert.ok(satisfies('3.18.4', schemastery));
  // DSH 0.2.3-alpha.4 and 0.3.0-alpha.1 pin different vendor builds.
  // Use peer resolver defaults: these prereleases need explicit branches.
  for (const version of ['4.2.0-alpha.3', '4.2.0-alpha.4', '4.2.1', '4.2.2-alpha.3']) {
    assert.ok(satisfies(version, cordis), version);
  }
  for (const version of ['3.20.0-alpha.3', '3.20.0-alpha.4', '3.20.0', '3.20.2-alpha.3']) {
    assert.ok(satisfies(version, schemastery), version);
  }
  assert.ok(!satisfies('5.0.0', cordis));
  assert.ok(!satisfies('4.0.0', schemastery));
});

test('manifest version is a plain release version (no prerelease suffix)', () => {
  assert.match(manifest.version, /^\d+\.\d+\.\d+$/);
});
