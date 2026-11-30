import assert from 'node:assert/strict';
import {execFileSync} from 'node:child_process';
import {mkdirSync, mkdtempDisposableSync, readFileSync, writeFileSync} from 'node:fs';
import {tmpdir} from 'node:os';
import {join} from 'node:path';
import {DatabaseSync} from 'node:sqlite';
import {test} from 'node:test';
import {createOrchestratorRuntime} from '../../workflow-orchestrator/src/server/runtime.ts';
import {OrchestratorHttpServer} from '../../workflow-orchestrator/src/server/http-router.ts';
import {WorkflowPlannerEngine} from '../../workflow-orchestrator/src/engines/planner.ts';
import {buildStructuralPmSlices, resolveWorkflowCustomization} from '../../workflow-orchestrator/src/core/pm-planner.ts';
import type {WorkflowDetailSnapshot} from '../../workflow-orchestrator/src/shared/api.ts';
import {DesignService} from '../src/service.ts';
import {DesignReviewService, type DesignRevision} from '../src/reviews.ts';
import {DesignHandoffService, verifyPmReceipt, type DesignHandoffReceipt} from '../src/handoff.ts';
import {projectConfirmedDesign} from '../src/pm-input.ts';
import type {DesignGeneration} from '../src/generator.ts';
import type {DesignBody} from '../src/design-schema.ts';

const fixture = JSON.parse(readFileSync(new URL('./step4-evidence.json', import.meta.url), 'utf8')) as {confirmedSnapshot: DesignRevision};
const generation = JSON.parse(readFileSync(new URL('./step2-evidence/service.json', import.meta.url), 'utf8')) as DesignGeneration;
type Runtime = Awaited<ReturnType<typeof createOrchestratorRuntime>>;
type HttpResult = {status: number; body: any};

function target(root: string) {
  const path = join(root, 'target'); mkdirSync(path); mkdirSync(join(path, 'src'));
  writeFileSync(join(path, 'src/service.ts'), 'export const count = () => 0;\n');
  const git = (args: string[]) => execFileSync('git', ['-C', path, ...args], {encoding: 'utf8', windowsHide: true}).trim();
  const commit = (message: string) => git(['-c', 'user.name=Handoff Test', '-c', 'user.email=handoff@example.test', 'commit', '-am', message]);
  git(['init', '-b', 'main']); git(['add', 'src/service.ts']); commit('Initial service');
  return {path, git, commit};
}
function services(runtime: Runtime, root: string, planner = runtime.planner) {
  const designs = new DesignService(runtime.store, {baseline: () => structuredClone(fixture.confirmedSnapshot.input.baseline)}, join(root, 'inputs'));
  const reviews = new DesignReviewService(runtime.store.db, designs);
  return {designs, reviews, handoffs: new DesignHandoffService(runtime.store, reviews, designs, planner)};
}
function save(runtime: Runtime, designs: DesignService, reviews: DesignReviewService, workspaceId: string, sourceCommit: string, confirm = true, body = structuredClone(fixture.confirmedSnapshot.body)) {
  const input = designs.create({baselineId: fixture.confirmedSnapshot.input.baseline.id, workspaceId, sourceCommit});
  const draft = reviews.createFromGeneration({...generation, designId: input.designId, input, body}, {actor: 'Designer', reason: '真实 Planner 原子交接联调'});
  if (!confirm) return draft;
  reviews.review(draft.designId, 1, {expectedHash: draft.contentSha256, actor: 'Reviewer', action: 'submit'});
  return reviews.review(draft.designId, 1, {expectedHash: draft.contentSha256, actor: 'Reviewer', action: 'confirm'});
}
async function request(server: OrchestratorHttpServer, path: string, body?: unknown): Promise<HttpResult> {
  const result = await fetch(server.getBaseUrl() + path, {method: body === undefined ? 'GET' : 'POST',
    headers: {Authorization: `Bearer ${server.getSessionToken()}`, 'Content-Type': 'application/json'}, body: body === undefined ? undefined : JSON.stringify(body)});
  return {status: result.status, body: await result.json()};
}
const postPath = (r: DesignRevision) => `/api/designs/${r.designId}/revisions/${r.revision}/handoff`;
const payload = (r: DesignRevision) => ({workspaceId: r.input.workspace.workspaceId, expectedHash: r.contentSha256});
const queryPath = (r: DesignRevision) => `${postPath(r)}?workspaceId=${r.input.workspace.workspaceId}&expectedHash=${r.contentSha256}`;
const tables = ['workflows', 'goal_specs', 'pm_reports', 'graph_nodes', 'graph_edges', 'validation_reports', 'audit_ledger', 'design_handoffs'];
const counts = (runtime: Runtime) => tables.map(table => runtime.store.db.prepare(`SELECT COUNT(*) AS count FROM ${table}`).get()!['count']);

function withSharedReadme(entryAction: 'reuse' | 'modify', counterAction: 'reuse' | 'modify'): DesignBody {
  const body = structuredClone(fixture.confirmedSnapshot.body);
  const [entry, counter] = body.modules;
  const nfr = 'NFR-bounded-memory';
  entry!.requirementIds = entry!.requirementIds.filter(id => id !== nfr);
  body.trace.find(row => row.requirementId === nfr)!.moduleIds = ['counter'];
  body.quality.find(row => row.requirementId === nfr)!.moduleIds = ['counter'];
  body.designChecks!.filter(c => c.requirementIds.includes(nfr)).forEach(c => {c.moduleIds = ['counter'];});
  entry!.files.push({path: 'README.md', action: entryAction});
  counter!.files.push({path: 'README.md', action: counterAction});
  return body;
}

test('structured handoff gives shared README reads no slice write scope and still rejects conflicting writers', async () => {
  using temp = mkdtempDisposableSync(join(tmpdir(), 'design-shared-readme-'));
  const repo = target(temp.path), runtime = await createOrchestratorRuntime({dataDir: join(temp.path, 'host'), seedSample: false});
  try {
    writeFileSync(join(repo.path, 'README.md'), '# Line counter\n');
    repo.git(['add', 'README.md']); repo.commit('Track shared README');
    const commit = repo.git(['rev-parse', 'HEAD']);
    const workspace = runtime.store.createWorkspace({name: 'Line counter', rootPath: repo.path});
    const {designs, reviews, handoffs} = services(runtime, temp.path);
    for (const action of ['reuse', 'modify'] as const) {
      const body = withSharedReadme(action, 'reuse');
      const confirmed = save(runtime, designs, reviews, workspace.id, commit, true, body);
      const {receipt} = handoffs.handoff(confirmed.designId, confirmed.revision, payload(confirmed));
      assert.equal(receipt.status, 'received', JSON.stringify(receipt.diagnostics));
      const report = receipt.workflow!.pmReport!;
      assert.deepEqual(report.slices.map(s => s.fileScope), [
        action === 'modify' ? ['src/service.ts', 'README.md'] : ['src/service.ts'],
        ['src/count.ts'],
      ]);
      assert.deepEqual(report.slices.map(s => s.requirementRefs), body.modules.map(m => m.requirementIds));
      assert.match(report.detectedModules[1]!.summary, /reuse README\.md/);
      assert.deepEqual(report.slices.map(s => s.readOnlyArtifacts ?? []), [
        action === 'reuse' ? ['README.md'] : [], ['README.md'],
      ]);
      assert.deepEqual(report.slices.map(s => receipt.workflow!.nodes.find(n => n.code === s.code)!.fileScope), report.slices.map(s => s.fileScope));

      const source = projectConfirmedDesign(confirmed, confirmed.contentSha256);
      const withSlices = (slices: typeof report.slices) => ({...receipt.workflow!, pmReport: {...report, slices}});
      const [first, second] = report.slices;
      for (const [change, expected] of [
        [{fileScope: []}, 'uncovered_module'],
        [{fileScope: [...second!.fileScope, 'README.md']}, action === 'reuse' ? 'unexpected_file_scope' : 'duplicate_write_scope'],
        [{requirementRefs: [...second!.requirementRefs, 'FR-unknown']}, 'unknown_requirement'],
        [{readOnlyArtifacts: []}, 'uncovered_module'],
      ] as const) {
        assert.ok(verifyPmReceipt(source, withSlices([first!, {...second!, ...change}]), receipt.workflowId)
          .some(d => d.code === expected), expected);
      }
    }
    const reuseOnly = withSharedReadme('reuse', 'modify');
    reuseOnly.modules[0]!.files = [{path: 'README.md', action: 'reuse'}];
    const only = save(runtime, designs, reviews, workspace.id, commit, true, reuseOnly);
    const {receipt} = handoffs.handoff(only.designId, only.revision, payload(only));
    assert.equal(receipt.status, 'received', JSON.stringify(receipt.diagnostics));
    const slice = receipt.workflow!.pmReport!.slices[0]!;
    assert.deepEqual(slice.fileScope, []);
    assert.deepEqual(slice.readOnlyArtifacts, ['README.md']);
    assert.equal(slice.executorKind, 'control');
    assert.equal(receipt.workflow!.nodes.find(n => n.code === slice.code)!.capabilityId, 'control:plane');
    assert.deepEqual(receipt.workflow!.pmReport!.slices[1]!.fileScope, ['src/count.ts', 'README.md']);

    // Force a merge with a distinct read-only reference in the extra module.
    const spec = receipt.workflow!.goalSpec;
    const modules = spec.modules!;
    const compacted = buildStructuralPmSlices({
      goalSpec: {...spec, modules: [...modules, {...modules[0]!, name: 'Extra documentation',
        readOnlyArtifacts: ['docs/design.md']}]},
      customization: resolveWorkflowCustomization({maxParallelWorkers: 2}, 'supervised'),
    });
    assert.equal(compacted.length, 2);
    assert.deepEqual(compacted[0]!.fileScope, []);
    assert.deepEqual(compacted[0]!.readOnlyArtifacts, ['README.md', 'docs/design.md']);
    assert.equal(compacted[0]!.executorKind, 'control');
    const before = counts(runtime);
    assert.throws(() => save(runtime, designs, reviews, workspace.id, commit, true, withSharedReadme('modify', 'modify')),
      (error: {status: number; details?: {diagnostics: Array<{code: string}>}}) =>
        error.status === 422 && error.details?.diagnostics.some(d => d.code === 'overlapping_write'));
    assert.deepEqual(counts(runtime), before);
  } finally {await runtime.stop();}
});

test('historical pending write-scope conflicts are repaired on the original workflow while signed-off and edited plans remain intact', async () => {
  using temp = mkdtempDisposableSync(join(tmpdir(), 'design-legacy-readme-'));
  const repo = target(temp.path), dataDir = join(temp.path, 'host');
  let runtime = await createOrchestratorRuntime({dataDir, seedSample: false});
  try {
    writeFileSync(join(repo.path, 'README.md'), '# Line counter\n');
    repo.git(['add', 'README.md']); repo.commit('Track shared README');
    const commit = repo.git(['rev-parse', 'HEAD']);
    const workspace = runtime.store.createWorkspace({name: 'Line counter', rootPath: repo.path});
    const {designs, reviews} = services(runtime, temp.path);
    const seedLegacy = (status: 'received' | 'pending_review') => {
      const snapshot = save(runtime, designs, reviews, workspace.id, commit, true, withSharedReadme('reuse', 'reuse'));
      const source = projectConfirmedDesign(snapshot, snapshot.contentSha256);
      const modules = source.goalSpec.modules!.map(({readOnlyArtifacts: _reads, ...m}, i) => ({
        ...m, artifacts: snapshot.body.modules[i]!.files.map(f => f.path),
      }));
      const detail = runtime.planner.importStructuredRequirements(workspace.id, {...source.goalSpec, modules});
      assert.deepEqual(detail.pmReport!.slices.map(s => s.fileScope), [['src/service.ts', 'README.md'], ['src/count.ts']]);
      runtime.store.db.prepare(`INSERT INTO design_handoffs
        (design_id, revision, workspace_id, workflow_id, created_at, content_sha256, pm_report_id, status, diagnostics_json, receipt_json)
        VALUES (?,?,?,?,?,?,?,?,?,?)`).run(snapshot.designId, snapshot.revision, workspace.id, detail.workflow.id,
        detail.workflow.createdAt, snapshot.contentSha256, detail.pmReport!.id, status,
        JSON.stringify(status === 'received' ? [] : [{code: 'uncovered_module', path: 'modules[1]', message: 'Legacy shared-file conflict'}]), JSON.stringify(detail));
      return {snapshot, detail};
    };
    const pending = seedLegacy('pending_review');
    const accepted = seedLegacy('received');
    const edited = seedLegacy('pending_review');
    runtime.planner.updateGoalSpec(edited.detail.workflow.id, {title: 'Edited after handoff'});
    await runtime.stop(); runtime = await createOrchestratorRuntime({dataDir, seedSample: false});
    const response = await request(runtime.server, queryPath(pending.snapshot));
    assert.equal(response.status, 200);
    const fixed = response.body as DesignHandoffReceipt;
    assert.equal(fixed.status, 'received', JSON.stringify(fixed.diagnostics));
    assert.equal(fixed.workflowId, pending.detail.workflow.id);
    assert.equal(fixed.workflow!.goalSpec.rawMarkdown, pending.snapshot.reviewMarkdown);
    assert.equal(fixed.designRef.contentSha256, pending.snapshot.contentSha256);
    assert.deepEqual(fixed.workflow!.pmReport!.slices.map(s => s.fileScope), [['src/service.ts'], ['src/count.ts']]);
    assert.deepEqual((await request(runtime.server, postPath(pending.snapshot), payload(pending.snapshot))).body, fixed);
    const acceptedResponse = await request(runtime.server, postPath(accepted.snapshot), payload(accepted.snapshot));
    assert.equal(acceptedResponse.body.status, 'received');
    assert.equal(acceptedResponse.body.pmReportId, accepted.detail.pmReport!.id);
    assert.deepEqual(acceptedResponse.body.workflow, accepted.detail);
    const editedResponse = await request(runtime.server, queryPath(edited.snapshot));
    assert.equal(editedResponse.body.status, 'pending_review');
    assert.equal(editedResponse.body.workflowId, edited.detail.workflow.id);
    assert.equal(editedResponse.body.workflow.goalSpec.title, 'Edited after handoff');
    assert.equal(runtime.store.listWorkflows().length, 3);
  } finally {await runtime.stop();}
});

test('atomic HTTP handoff: failed ledger write rolls back all PM artifacts; concurrent retries commit once, broadcast after commit, and recover after source drift/restart', async () => {
  using temp = mkdtempDisposableSync(join(tmpdir(), 'design-handoff-'));
  const repo = target(temp.path), dataDir = join(temp.path, 'host');
  let runtime = await createOrchestratorRuntime({dataDir, seedSample: false});
  let server: OrchestratorHttpServer | undefined;
  try {
    const events: Array<{workflowId: string; linked: number; pmReports: number}> = [];
    let abortOnCommit: AbortController | null = null;
    const planner = new WorkflowPlannerEngine(runtime.store, (_type, workflowId) => {
      using observer = new DatabaseSync(join(dataDir, 'orchestrator.sqlite'), {readOnly: true});
      events.push({workflowId, linked: Number(observer.prepare('SELECT COUNT(*) AS count FROM design_handoffs WHERE workflow_id=?').get(workflowId)!['count']),
        pmReports: Number(observer.prepare('SELECT COUNT(*) AS count FROM pm_reports WHERE workflow_id=?').get(workflowId)!['count'])});
      abortOnCommit?.abort();
    });
    const {designs, reviews, handoffs} = services(runtime, temp.path, planner);
    server = new OrchestratorHttpServer({...runtime, designs, designReviews: reviews, designHandoffs: handoffs, planner}); await server.start(0);
    const workspace = runtime.store.createWorkspace({name: 'Handoff target', rootPath: repo.path});
    const commit = repo.git(['rev-parse', 'HEAD']);
    const confirmed = save(runtime, designs, reviews, workspace.id, commit);
    const draft = save(runtime, designs, reviews, workspace.id, commit, false);
    assert.equal((await request(server, postPath(draft), payload(draft))).status, 409);
    assert.equal((await request(server, postPath(confirmed), {...payload(confirmed), expectedHash: '0'.repeat(64)})).status, 409);
    assert.equal((await request(server, postPath(confirmed), {...payload(confirmed), workspaceId: 'other-workspace'})).status, 409);
    runtime.store.db.prepare('UPDATE workspaces SET description=? WHERE id=?').run('hama-document-workspace', workspace.id);
    assert.equal((await request(server, postPath(confirmed), payload(confirmed))).status, 422);
    runtime.store.db.prepare('UPDATE workspaces SET description=? WHERE id=?').run('', workspace.id);
    assert.equal((await request(server, queryPath(confirmed))).status, 404);
    const beforeFailure = counts(runtime);
    runtime.store.db.exec(`CREATE TRIGGER test_handoff_failure BEFORE INSERT ON design_handoffs
      BEGIN SELECT RAISE(ABORT, 'injected handoff failure'); END;`);
    const failure = await request(server, postPath(confirmed), payload(confirmed));
    assert.equal(failure.status, 500); assert.match(failure.body.error, /injected handoff failure/);
    assert.deepEqual(counts(runtime), beforeFailure); assert.deepEqual(events, []);
    runtime.store.db.exec('DROP TRIGGER test_handoff_failure');
    // Graph validation errors must retain a draft and its diagnostics, rather than discard the handoff.
    runtime.store.listCapabilities().filter(c => c.executorKind === 'agent').forEach(c => runtime.store.setCapabilityProbe(c.id, false, 'offline gate fixture', false));
    const responses = await Promise.all([request(server, postPath(confirmed), payload(confirmed)), request(server, postPath(confirmed), payload(confirmed))]);
    assert.deepEqual(responses.map(r => r.status).sort(), [200, 201]);
    const receipt = responses[0]!.body as DesignHandoffReceipt;
    assert.equal(receipt.status, 'received', JSON.stringify(receipt.diagnostics));
    assert.deepEqual(responses[1]!.body, receipt); assert.ok(receipt.pmReportId);
    assert.equal(receipt.workflow!.pmReport!.workflowId, receipt.workflowId);
    assert.equal(receipt.workflow!.goalSpec.rawMarkdown, confirmed.reviewMarkdown);
    assert.ok(receipt.workflow!.validation.errorCount > 0); assert.equal(receipt.workflow!.workflow.status, 'draft');
    assert.deepEqual(events, [{workflowId: receipt.workflowId, linked: 1, pmReports: 1}]);
    assert.equal(runtime.store.listWorkflows().length, 1);
    assert.equal(runtime.store.db.prepare('SELECT COUNT(*) AS count FROM design_handoffs').get()!['count'], 1);
    assert.equal(runtime.store.db.prepare('SELECT pm_report_id FROM design_handoffs WHERE workflow_id=?').get(receipt.workflowId)!['pm_report_id'], receipt.pmReportId);
    assert.deepEqual((await request(server, `/api/workflows/${receipt.workflowId}/design-handoff`)).body, receipt);
    const lostResponseDesign = save(runtime, designs, reviews, workspace.id, commit);
    const controller = new AbortController(); abortOnCommit = controller;
    await assert.rejects(fetch(server.getBaseUrl() + postPath(lostResponseDesign), {method: 'POST', signal: controller.signal,
      headers: {Authorization: `Bearer ${server.getSessionToken()}`, 'Content-Type': 'application/json'}, body: JSON.stringify(payload(lostResponseDesign))}), /abort/i);
    abortOnCommit = null;
    const recoveredLost = await request(server, queryPath(lostResponseDesign));
    assert.equal(recoveredLost.status, 200); assert.equal(recoveredLost.body.status, 'received');
    assert.equal((await request(server, postPath(lostResponseDesign), payload(lostResponseDesign))).body.workflowId, recoveredLost.body.workflowId);
    // A second confirmed design bound to the old source has no ledger yet.
    const stale = save(runtime, designs, reviews, workspace.id, commit);
    writeFileSync(join(repo.path, 'src/service.ts'), 'export const count = () => 1;\n'); repo.commit('Change service after confirmation');
    const beforeDrift = counts(runtime);
    const drift = await request(server, postPath(stale), payload(stale));
    assert.equal(drift.status, 409); assert.equal(drift.body.details.route, 'design_review');
    assert.deepEqual(drift.body.details.changedPaths, ['src/service.ts']); assert.equal(drift.body.details.affectedModules[0].id, 'entry');
    assert.deepEqual(counts(runtime), beforeDrift);
    assert.deepEqual((await request(server, postPath(confirmed), payload(confirmed))).body, receipt);
    assert.deepEqual((await request(server, queryPath(confirmed))).body, receipt);
    assert.equal(events.length, 2);
    const evidence = process.env['DESIGN_HANDOFF_EVIDENCE'];
    if (evidence) writeFileSync(evidence, JSON.stringify({confirmedSnapshot: confirmed, receipt, sourceConflict: drift.body}, null, 2) + '\n');
    await server.stop(); server = undefined; await runtime.stop(); runtime = await createOrchestratorRuntime({dataDir, seedSample: false});
    assert.deepEqual((await request(runtime.server, postPath(confirmed), payload(confirmed))).body, receipt);
    assert.deepEqual((await request(runtime.server, `/api/workflows/${receipt.workflowId}/design-handoff`)).body, receipt);
    // Downstream edits cannot overwrite the initial, version-bound PM acknowledgement.
    runtime.planner.updateGoalSpec(receipt.workflowId, {title: 'Edited downstream title'});
    assert.deepEqual((await request(runtime.server, queryPath(confirmed))).body, receipt);
    assert.equal(runtime.store.listWorkflows().length, 2);
  } finally {await server?.stop(); await runtime.stop();}
});

test('missing reports and input mismatches keep a pending ledger; queries recover the original workflow without another import', async () => {
  using temp = mkdtempDisposableSync(join(tmpdir(), 'design-handoff-pending-'));
  const repo = target(temp.path), runtime = await createOrchestratorRuntime({dataDir: join(temp.path, 'host'), seedSample: false});
  let server: OrchestratorHttpServer | undefined;
  try {
    const {designs, reviews} = services(runtime, temp.path);
    const workspace = runtime.store.createWorkspace({name: 'Pending target', rootPath: repo.path});
    let fault: 'missing' | 'input' | null = 'missing', imports = 0;
    const alter = (detail: WorkflowDetailSnapshot): WorkflowDetailSnapshot => fault === 'missing' ? {...detail, pmReport: null}
      : fault === 'input' ? {...detail, goalSpec: {...detail.goalSpec, rawMarkdown: 'wrong revision'}} : detail;
    const handoffs = new DesignHandoffService(runtime.store, reviews, designs, {
      importStructuredRequirements: (id, source, options) => {imports++; return alter(runtime.planner.importStructuredRequirements(id, source, options));},
      getWorkflowDetail: id => alter(runtime.planner.getWorkflowDetail(id)),
      replanFromGoalSpec: (id, options) => runtime.planner.replanFromGoalSpec(id, options),
    });
    server = new OrchestratorHttpServer({...runtime, designs, designReviews: reviews, designHandoffs: handoffs}); await server.start(0);
    for (const currentFault of ['missing', 'input'] as const) {
      fault = currentFault;
      const confirmed = save(runtime, designs, reviews, workspace.id, repo.git(['rev-parse', 'HEAD']));
      const first = await request(server, postPath(confirmed), payload(confirmed));
      assert.equal(first.status, 201); assert.equal(first.body.status, 'pending_review');
      assert.ok(first.body.diagnostics.some((d: {code: string}) => d.code === (fault === 'missing' ? 'missing_pm_report' : 'input_mismatch')));
      const count = imports;
      const retry = await request(server, postPath(confirmed), payload(confirmed));
      assert.equal(retry.status, 200); assert.equal(retry.body.workflowId, first.body.workflowId); assert.equal(imports, count);
      fault = null;
      const recovered = await request(server, queryPath(confirmed));
      assert.equal(recovered.status, 200); assert.equal(recovered.body.status, 'received', JSON.stringify(recovered.body.diagnostics));
      assert.equal(recovered.body.workflowId, first.body.workflowId); assert.equal(imports, count);
      assert.ok(recovered.body.pmReportId); assert.equal(recovered.body.workflow.pmReport.workflowId, recovered.body.workflowId);
      const source = projectConfirmedDesign(confirmed, confirmed.contentSha256);
      const detail = recovered.body.workflow as WorkflowDetailSnapshot;
      assert.deepEqual(verifyPmReceipt(source, detail, recovered.body.workflowId), []);
      const badReport = {...detail, pmReport: {...detail.pmReport!, workflowId: 'wrong-workflow'}};
      assert.ok(verifyPmReceipt(source, badReport, recovered.body.workflowId).some(d => d.code === 'pm_report_mismatch'));
      const badModule = {...detail, pmReport: {...detail.pmReport!, detectedModules: []}};
      assert.ok(verifyPmReceipt(source, badModule, recovered.body.workflowId).some(d => d.code === 'module_mismatch'));
      const badSlice = {...detail, pmReport: {...detail.pmReport!, slices: []}};
      assert.ok(verifyPmReceipt(source, badSlice, recovered.body.workflowId).some(d => d.code === 'uncovered_module'));
    }
    assert.equal(imports, 2); assert.equal(runtime.store.listWorkflows().length, 2);
  } finally {await server?.stop(); await runtime.stop();}
});
