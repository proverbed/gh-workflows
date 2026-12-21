// Evaluates the `estimate` job's own `if:` in estimate-story-points.yml against
// real event shapes (#6). Run with:  node --test scripts/estimate-trigger.test.cjs
//
// Every run that `if:` lets through is a paid Claude call. It used to accept any
// comment that *contained* `/estimate`, so a comment that only mentioned a path
// such as `scripts/estimate-alert.cjs`, or any comment on a pull request, started
// a run. The condition is not compared as a string (a wrong expression passes a
// string compare the moment the expected literal is updated with it): it is
// parsed and evaluated, so mutating any clause turns a case below red. The
// README's example caller `if:` for skipping alert issues is evaluated the same
// way, combined with the job's own, since callers copy it.
'use strict';

const { describe, it } = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');

const WORKFLOW = path.join(__dirname, '..', '.github', 'workflows', 'estimate-story-points.yml');

/*
 * Minimal evaluator for the GitHub-expression shape this `if:` uses: `&&`/`||`
 * terms with parenthesised grouping and `!`, where each leaf is
 * `<ctx-path> == '<literal>'`, `contains(<ctx-path>, '<literal>')`,
 * `startsWith(<ctx-path>, '<literal>')`, or a bare `<ctx-path>` read for
 * truthiness. Anything else throws rather than quietly evaluating to false: a
 * term the evaluator silently could not read would make every case pass.
 */
function resolvePath(pathExpr, context) {
  const keys = pathExpr.split('.');
  // `a.*.b` is GitHub's object filter: over an array it collects `b` from each
  // element, and a missing array filters to []. Over an object GitHub filters its
  // values, which this does not model, so it refuses.
  const walk = (acc, i) => {
    if (i === keys.length) return acc;
    if (keys[i] === '*') {
      if (acc == null) return [];
      if (!Array.isArray(acc)) throw new Error(`unsupported object filter over a non-array: ${pathExpr}`);
      return acc.map((item) => walk(item, i + 1));
    }
    if (acc == null) return undefined;
    return walk(acc[keys[i]], i + 1);
  };
  return walk(context, 0);
}

// GitHub's falsy values; an unset property reads as null. Objects and arrays are truthy.
function truthy(value) {
  return !(value === undefined || value === null || value === false || value === 0 || value === '' || Number.isNaN(value));
}

// GitHub compares strings in `==`, `contains` and `startsWith` ignoring case.
const fold = (value) => String(value).toLowerCase();

// Split on a top-level operator only: one outside parentheses and quoted
// literals. Returns null when the operator does not occur at depth 0.
function splitTopLevel(expr, operator) {
  const parts = [];
  let depth = 0;
  let quoted = false;
  let start = 0;
  for (let i = 0; i < expr.length; i += 1) {
    const ch = expr[i];
    if (ch === "'") quoted = !quoted;
    else if (!quoted && ch === '(') depth += 1;
    else if (!quoted && ch === ')') depth -= 1;
    else if (!quoted && depth === 0 && expr.startsWith(operator, i)) {
      parts.push(expr.slice(start, i));
      i += operator.length - 1;
      start = i + 1;
    }
  }
  if (!parts.length) return null;
  parts.push(expr.slice(start));
  return parts.map((part) => part.trim()).filter(Boolean);
}

function evaluateTerm(term, context) {
  const eq = /^([\w.]+)\s*==\s*'([^']*)'$/.exec(term);
  if (eq) {
    const actual = resolvePath(eq[1], context);
    // GitHub coerces for `==`, so an unset property compares equal to ''.
    if (actual === undefined || actual === null) return eq[2] === '';
    // Number/boolean coercion against a string is not modelled: refuse it.
    if (typeof actual !== 'string') throw new Error(`unsupported == over a ${typeof actual}: ${term}`);
    return fold(actual) === fold(eq[2]);
  }
  const contains = /^contains\(\s*([\w.*]+)\s*,\s*'([^']*)'\s*\)$/.exec(term);
  if (contains) {
    const value = resolvePath(contains[1], context);
    // Over an array, `contains` is membership; over a string, a substring test.
    // An unset value casts to '' and contains nothing.
    if (Array.isArray(value)) return value.some((item) => typeof item === 'string' && fold(item) === fold(contains[2]));
    if (value == null) return false;
    if (typeof value !== 'string') throw new Error(`unsupported contains over a ${typeof value}: ${term}`);
    return fold(value).includes(fold(contains[2]));
  }
  const startsWith = /^startsWith\(\s*([\w.]+)\s*,\s*'([^']*)'\s*\)$/.exec(term);
  if (startsWith) {
    const value = resolvePath(startsWith[1], context);
    if (value == null) return false;
    if (typeof value !== 'string') throw new Error(`unsupported startsWith over a ${typeof value}: ${term}`);
    return fold(value).startsWith(fold(startsWith[2]));
  }
  // A bare context path, as in `!github.event.issue.pull_request`: GitHub truthiness.
  if (/^\w+(?:\.\w+)+$/.test(term)) return truthy(resolvePath(term, context));
  throw new Error(`unsupported expression term: ${term}`);
}

function evaluateExpression(expr, context) {
  const trimmed = expr.trim();

  const ors = splitTopLevel(trimmed, '||');
  if (ors) return ors.some((part) => evaluateExpression(part, context));

  const ands = splitTopLevel(trimmed, '&&');
  if (ands) return ands.every((part) => evaluateExpression(part, context));

  // `!` binds tighter than `&&`/`||`, so it is peeled only once neither splits.
  // `!a == 'x'` is refused: GitHub's docs give no precedence between `!` and `==`.
  if (trimmed.startsWith('!')) {
    const operand = trimmed.slice(1);
    if (splitTopLevel(operand, '==')) throw new Error(`unsupported expression term: ${trimmed}`);
    return !evaluateExpression(operand, context);
  }

  const inner = /^\((.*)\)$/s.exec(trimmed);
  if (inner) return evaluateExpression(inner[1], context);

  return evaluateTerm(trimmed, context);
}

// The `estimate` job's `if: |` block, comments stripped and whitespace folded.
// Scoped to that job so a step-level `if:` further down is never read instead.
function conditionOf(yamlText, source) {
  const config = yamlText
    .split('\n')
    .filter((line) => !line.trim().startsWith('#'))
    .join('\n');
  const job = /^jobs:\n {2}estimate:\n((?: {4}.*\n|\n)+)/m.exec(config);
  if (!job) throw new Error(`no \`estimate\` job found in ${source}`);
  const ifBlock = /^ {4}if: \|\n((?: {6}.*\n)+)/m.exec(job[1]);
  if (!ifBlock) throw new Error(`the \`estimate\` job in ${source} has no \`if: |\` block`);
  return ifBlock[1].replace(/\s+/g, ' ').trim();
}

const readCondition = () => conditionOf(fs.readFileSync(WORKFLOW, 'utf8'), 'estimate-story-points.yml');

// The README's example caller `if:` for skipping alert issues: the one fenced
// yaml block whose `estimate` job both has an `if: |` and calls this workflow.
// It sits inside a list item, so its fence indent is stripped first.
function readReadmeCallerCondition() {
  const readme = fs.readFileSync(path.join(__dirname, '..', 'README.md'), 'utf8');
  const callers = [...readme.matchAll(/^( *)```yaml\n([\s\S]*?)^\1```$/gm)]
    .map(([, indent, body]) => body
      .split('\n')
      .map((line) => (line.startsWith(indent) ? line.slice(indent.length) : line))
      .join('\n'))
    .filter((body) => /^ {4}if: \|$/m.test(body)
      && body.includes('uses: proverbed/gh-workflows/.github/workflows/estimate-story-points.yml'));
  if (callers.length !== 1) throw new Error(`expected one README caller example with an \`if:\`, found ${callers.length}`);
  return conditionOf(callers[0], 'the README caller example');
}

const run = (github) => evaluateExpression(readCondition(), { github });
// A caller job's `if:` is evaluated first; only when it passes does the called
// workflow's own job `if:` get a say, against the same `github` context.
const runViaReadmeCaller = (github) =>
  evaluateExpression(readReadmeCallerCondition(), { github }) && run(github);
const issues = (event) => ({ event_name: 'issues', event });
const comment = (body, issue = {}, action = 'created') => ({ event_name: 'issue_comment', event: { action, comment: { body }, issue } });
const ON_A_PR = { pull_request: { url: 'https://api.github.com/repos/o/r/pulls/1' } };

describe('evaluator', () => {
  it('reads every shape the condition uses, and is itself falsifiable', () => {
    const labeled = issues({ action: 'labeled', label: { name: 'Estimate' } });
    assert.equal(evaluateExpression("github.event.label.name == 'estimate'", { github: labeled }), true);
    assert.equal(evaluateExpression("github.event.label.name == 'bug'", { github: labeled }), false);
    assert.equal(evaluateExpression("contains(github.event.comment.body, '/estimate')", { github: comment('see a/estimate') }), true);
    assert.equal(evaluateExpression("startsWith(github.event.comment.body, '/estimate')", { github: comment('/Estimate now') }), true);
    assert.equal(evaluateExpression("startsWith(github.event.comment.body, '/estimate')", { github: comment('see a/estimate') }), false);
    assert.equal(evaluateExpression('!github.event.issue.pull_request', { github: comment('x', ON_A_PR) }), false);
    assert.equal(evaluateExpression('!github.event.issue.pull_request', { github: comment('x') }), true);
    const ctx = { github: comment('x', { labels: [{ name: 'Deploy-Failure' }] }) };
    assert.equal(evaluateExpression("contains(github.event.issue.labels.*.name, 'deploy-failure')", ctx), true);
    assert.equal(evaluateExpression("contains(github.event.issue.labels.*.name, 'deploy')", ctx), false);
    // `&&` binds inside its parentheses, `||` outside them.
    const grouped = "github.event_name == 'issues' && (github.event.action == 'opened' || github.event.action == 'labeled')";
    assert.equal(evaluateExpression(grouped, { github: issues({ action: 'labeled' }) }), true);
    assert.equal(evaluateExpression(grouped, { github: issues({ action: 'closed' }) }), false);
  });

  it('refuses what it cannot read instead of answering false', () => {
    assert.throws(() => evaluateExpression('always()', { github: {} }), /unsupported/);
    assert.throws(() => evaluateExpression("endsWith(github.event.comment.body, 'x')", { github: comment('x') }), /unsupported/);
    assert.throws(() => evaluateExpression("!github.event.action == 'opened'", { github: issues({ action: 'opened' }) }), /unsupported/);
    assert.throws(() => evaluateExpression("github.event.issue.number == '7'", { github: issues({ issue: { number: 7 } }) }), /unsupported/);
    assert.throws(() => evaluateExpression("startsWith(github.event.issue.labels, 'x')", { github: comment('x', { labels: [] }) }), /unsupported/);
  });
});

describe('estimate job `if:` (#6)', () => {
  it('runs for a manual dispatch, a new issue and the `estimate` label', () => {
    assert.equal(run({ event_name: 'workflow_dispatch', event: {} }), true);
    assert.equal(run(issues({ action: 'opened', issue: { labels: [] } })), true);
    assert.equal(run(issues({ action: 'labeled', label: { name: 'estimate' } })), true);
  });

  it('skips every other label and every other issue action', () => {
    ['bug', 'enhancement', 'deploy-failure'].forEach((name) => {
      assert.equal(run(issues({ action: 'labeled', label: { name } })), false, `labeled ${name}`);
    });
    ['edited', 'closed', 'reopened', 'assigned', 'unlabeled'].forEach((action) => {
      assert.equal(run(issues({ action, label: { name: 'estimate' } })), false, `issues ${action}`);
    });
  });

  it('a comment that starts with `/estimate` still runs, in any case', () => {
    ['/estimate', '/estimate again please', '/Estimate', '/ESTIMATE\n\nthe scope changed'].forEach((body) => {
      assert.equal(run(comment(body)), true, JSON.stringify(body));
    });
  });

  it('a comment that only mentions `/estimate` somewhere starts no run', () => {
    [
      'Fixed in `scripts/estimate-alert.cjs`.',
      'see .github/workflows/estimate-story-points.yml',
      'please /estimate this',
      'looks good',
    ].forEach((body) => assert.equal(run(comment(body)), false, JSON.stringify(body)));
  });

  it('a `/estimate` comment on a pull request starts no run', () => {
    assert.equal(run(comment('/estimate', ON_A_PR)), false);
  });

  it('only a new `/estimate` comment runs: editing or deleting one starts no run (#8)', () => {
    // A caller that subscribes to `issue_comment` without `types: [created]`
    // also receives edited and deleted events; each would be a paid call.
    assert.equal(run(comment('/estimate', {}, 'created')), true);
    ['edited', 'deleted'].forEach((action) => {
      assert.equal(run(comment('/estimate', {}, action)), false, action);
    });
  });

  it('leaves label exclusions to the caller: a new issue runs whatever its labels', () => {
    // Which issues are automatic alerts is each caller's own vocabulary, so the
    // shared job does not guess at it; a caller skips those in its own `if:`
    // (see README). If a label exclusion is ever added here, change this case
    // on purpose and document it for every caller.
    ['deploy-failure', 'estimate-failure', 'runner-offline', 'bug'].forEach((name) => {
      assert.equal(run(issues({ action: 'opened', issue: { labels: [{ name }] } })), true, `opened with ${name}`);
    });
  });
});

describe('README caller example that skips alert issues', () => {
  // The README tells every caller to copy this `if:`, and says the shared job's
  // own `if:` still applies after it. Both halves are evaluated here together.
  const ALERT = { labels: [{ name: 'deploy-failure' }] };
  const PLAIN = { labels: [{ name: 'bug' }] };

  it('skips an alert issue when it opens and on a `/estimate` comment', () => {
    assert.equal(runViaReadmeCaller(issues({ action: 'opened', issue: ALERT })), false);
    assert.equal(runViaReadmeCaller(issues({ action: 'opened', issue: { labels: [{ name: 'Deploy-Failure' }] } })), false);
    assert.equal(runViaReadmeCaller(comment('/estimate', ALERT)), false);
  });

  it('still runs a dispatch, and the `estimate` label on an alert issue', () => {
    assert.equal(runViaReadmeCaller({ event_name: 'workflow_dispatch', event: { inputs: { issue_number: '7' } } }), true);
    assert.equal(runViaReadmeCaller(issues({ action: 'labeled', label: { name: 'estimate' }, issue: ALERT })), true);
  });

  it('leaves every other issue to the shared job', () => {
    assert.equal(runViaReadmeCaller(issues({ action: 'opened', issue: PLAIN })), true);
    assert.equal(runViaReadmeCaller(issues({ action: 'opened', issue: { labels: [] } })), true);
    assert.equal(runViaReadmeCaller(comment('/estimate', PLAIN)), true);
    // The caller lets these through; the shared job's own `if:` stops them.
    assert.equal(runViaReadmeCaller(issues({ action: 'labeled', label: { name: 'bug' }, issue: PLAIN })), false);
    assert.equal(runViaReadmeCaller(comment('/estimate', { ...PLAIN, ...ON_A_PR })), false);
    assert.equal(runViaReadmeCaller(comment('Fixed in `scripts/estimate-alert.cjs`.', PLAIN)), false);
  });
});
