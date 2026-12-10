import assert from 'node:assert/strict';
import test from 'node:test';
import { mkdtemp, rm } from 'node:fs/promises';
import { join } from 'node:path';
import { tmpdir } from 'node:os';
import { EvidenceArchive } from '../evidence/archive.js';
import { exportTransfer, importTransfer, verifyTransfer } from '../evidence/transfer.js';
import { readingDiff, translate } from '../lab/cards.js';
import { reaudit } from '../lab/reaudit.js';
import { buildLedger, validateIntake } from '../protocol/references.js';
import { fingerprint } from '../protocol/rules.js';
import { combineRecords } from '../protocol/trials.js';
import {
  biasedPayload, fit, fullRanges, held, independentIntake, makePlan, plannedReadings,
  rawPlan, suspectIntake, synthetic, validatePlanHelper,
} from './reference-helpers.js';

const plan = makePlan();
const fieldIds = plan.fields.map(field => field.id);
const settingsOf = new Map(plan.probes.map(probe => [probe.id, probe.settings]));

function ledger(intakes) {
  return buildLedger(plan, intakes.map(intake => validateIntake(intake, plan)));
}

function joined(capture) {
  return combineRecords(plan, [capture]);
}

function biasedCapture(bias, trialIds = [...fit, ...held]) {
  const alternatives = {};
  for (const id of trialIds) alternatives[id] = biasedPayload(settingsOf.get(id), bias);
  return synthetic(plan, trialIds, 1, alternatives);
}

test('independent intake rejects readings outside its declared effective range', () => {
  const narrow = { ...fullRanges, level: { low: 0, high: 500 } };
  const intake = independentIntake(plan, 'secondary-meter', narrow,
    plannedReadings(plan, ['check-low']));
  assert.throws(() => validateIntake(intake, plan), { code: 'OUT_OF_SCOPE', message: /check-low/ });
  const inRange = independentIntake(plan, 'secondary-meter',
    { ...fullRanges, level: { low: -100, high: 1000 } }, plannedReadings(plan, ['check-low']));
  assert.equal(validateIntake(inRange, plan).instrument, 'secondary-meter');
});

test('source review must restate the planned reference and carry a bias band per field', () => {
  const bias = Object.fromEntries(fieldIds.map(id => [id, { low: -3, high: 3 }]));
  const review = suspectIntake(plan, 'precision-ref-a', fit, bias);
  assert.equal(validateIntake(review, plan).independent, false);
  const tampered = structuredClone(review);
  tampered.readings[0].values.level += 1;
  assert.throws(() => validateIntake(tampered, plan), { code: 'REFERENCE_CONFLICT' });
  const noBand = structuredClone(review);
  delete noBand.bias;
  assert.throws(() => validateIntake(noBand, plan), { code: 'INVALID_REFERENCE', message: /batch bias/ });
  const independentWithBand = independentIntake(plan, 'secondary-meter', fullRanges,
    plannedReadings(plan, held));
  independentWithBand.bias = bias;
  assert.throws(() => validateIntake(independentWithBand, plan), { code: 'INVALID_REFERENCE' });
});

test('common batch bias keeps the true layout viable while exact-fit analysis rejects it', () => {
  const bias = { level: 4 }
  const capture = biasedCapture(bias);
  const review = suspectIntake(plan, 'precision-ref-a', [...fit, ...held],
    Object.fromEntries(fieldIds.map(id => [id, { low: -8, high: 8 }])));
  const result = reaudit(plan, joined(capture), ledger([review]));
  assert.equal(result.layoutVerdict, 'acceptable');
  const level = result.fields.find(item => item.id === 'level');
  const chosen = level.surviving.find(item => item.candidate === 'a-level');
  assert.equal(chosen.verdict, 'common-bias');
  assert.deepEqual(chosen.impliedBias, { numerator: '4', denominator: '1' });
  assert.equal(result.issuable, false);
  assert.ok(result.independence.find(item => item.field === 'level').reasons
    .some(reason => reason.role === 'fit'));
});

test('candidate with non-constant implied offset only earns bounded support and stays out of layouts', () => {
  const drift = { level: 4 };
  const alternatives = {
    zero: biasedPayload(settingsOf.get('zero'), { level: 4 }),
    rise: biasedPayload(settingsOf.get('rise'), { level: 7 }),
  };
  const capture = synthetic(plan, [...fit, ...held], 1, alternatives);
  const review = suspectIntake(plan, 'precision-ref-a', [...fit, ...held],
    Object.fromEntries(fieldIds.map(id => [id, { low: -10, high: 10 }])));
  const result = reaudit(plan, joined(capture), ledger([review]));
  const level = result.fields.find(item => item.id === 'level');
  const bounded = level.boundedOnly.find(item => item.candidate === 'a-level');
  assert.ok(bounded);
  assert.equal(bounded.impliedBias, null);
  assert.deepEqual(bounded.boundedTrials.map(item => item.trial), ['rise', 'zero']);
  assert.ok(!level.surviving.some(item => item.candidate === 'a-level'));
});

test('bias outside the declared band hard-rejects the candidate', () => {
  const capture = biasedCapture({ level: 12 });
  const review = suspectIntake(plan, 'precision-ref-a', [...fit, ...held],
    Object.fromEntries(fieldIds.map(id => [id, { low: -8, high: 8 }])));
  const result = reaudit(plan, joined(capture), ledger([review]));
  const level = result.fields.find(item => item.id === 'level');
  assert.ok(level.rejected.some(item => item.candidate === 'a-level'));
  assert.equal(result.layoutVerdict, 'not-unique');
});

function observedReadings(plan, probeIds, bias) {
  return probeIds.map(id => ({
    probe: id,
    values: Object.fromEntries(plan.fields.map(({ id: field }) => {
      const value = plan.probes.find(probe => probe.id === id).reference[field];
      return [field, value === null ? null : value - (bias[field] ?? 0)];
    })),
  }));
}

test('independent meter inside its range anchors the bias and unlocks issuance', () => {
  const bias = { level: 4 };
  const capture = biasedCapture(bias);
  const review = suspectIntake(plan, 'precision-ref-a', [...fit, ...held],
    Object.fromEntries(fieldIds.map(id => [id, { low: -8, high: 8 }])));
  const meter = independentIntake(plan, 'secondary-meter', fullRanges, observedReadings(plan, held, bias));
  const result = reaudit(plan, joined(capture), ledger([review, meter]));
  assert.equal(result.layoutVerdict, 'acceptable');
  const level = result.independence.find(item => item.field === 'level');
  assert.deepEqual(level.independentInstruments, ['secondary-meter']);
  assert.equal(level.verifyIndependent, 2);
  assert.equal(level.fitIndependent, 0);
  assert.equal(result.issuable, false);
  const fitMeter = independentIntake(plan, 'secondary-meter', fullRanges,
    observedReadings(plan, [...fit, ...held], bias));
  const anchored = reaudit(plan, joined(capture), ledger([review, fitMeter]));
  assert.equal(anchored.issuable, true);
  const chosen = anchored.fields.find(item => item.id === 'level')
    .surviving.find(item => item.candidate === 'a-level');
  assert.ok(chosen);
  // 独立仪表在每个工况精确吻合，未产生任何独立不符
  assert.deepEqual(anchored.validation.mismatches, []);
  const anchoredLevel = anchored.independence.find(item => item.field === 'level');
  assert.equal(anchoredLevel.fitIndependent, 2);
  assert.equal(anchoredLevel.verifyIndependent, 2);
});

test('independent meter reading that disagrees with the frames hard-fails verification', () => {
  const capture = biasedCapture({ level: 4 });
  const review = suspectIntake(plan, 'precision-ref-a', [...fit, ...held],
    Object.fromEntries(fieldIds.map(id => [id, { low: -8, high: 8 }])));
  const wrong = structuredClone(independentIntake(plan, 'secondary-meter', fullRanges,
    plannedReadings(plan, held)));
  wrong.readings[0].values.level += 1;
  const result = reaudit(plan, joined(capture), ledger([review, wrong]));
  assert.equal(result.layoutVerdict, 'verification-failed');
  assert.ok(result.validation.mismatches.some(item => item.source === 'independent'));
  assert.equal(result.issuable, false);
});

test('a retest using the same suspect reference is never counted as independent evidence', async t => {
  const root = await mkdtemp(join(tmpdir(), 'flowglass-ref-'));
  t.after(() => rm(root, { recursive: true, force: true }));
  const vault = new EvidenceArchive(join(root, 'archive'));
  const capture = biasedCapture({ level: 4 });
  const stored = await vault.submit(plan, capture);
  const review = await vault.submitReference(plan,
    suspectIntake(plan, 'precision-ref-a', [...fit, ...held],
      Object.fromEntries(fieldIds.map(id => [id, { low: -8, high: 8 }]))));
  const retestReview = await vault.submitReference(plan, {
    ...suspectIntake(plan, 'precision-ref-a', held,
      Object.fromEntries(fieldIds.map(id => [id, { low: -8, high: 8 }]))),
  });
  const audit = await vault.referenceAudit([stored.id], [review.id, retestReview.id]);
  const level = audit.independence.find(item => item.field === 'level');
  assert.equal(level.verifyIndependent, 0);
  assert.deepEqual(level.suspectInstruments, ['precision-ref-a']);
  assert.equal(audit.issuable, false);
  const reissued = await vault.reissue([stored.id], [review.id, retestReview.id]);
  assert.equal(reissued.issued, false);
  assert.equal(reissued.outcome, 'independence-limited');
});

test('reissue writes a new card while the original card still verifies against its fixed evidence', async t => {
  const root = await mkdtemp(join(tmpdir(), 'flowglass-ref-'));
  t.after(() => rm(root, { recursive: true, force: true }));
  const vault = new EvidenceArchive(join(root, 'archive'));
  const clean = await vault.submit(plan, synthetic(plan, [...fit, ...held]));
  const original = await vault.issue([clean.id]);
  assert.equal(original.issued, true);
  const biased = await vault.submit(plan, biasedCapture({ level: 4 }));
  const review = await vault.submitReference(plan,
    suspectIntake(plan, 'precision-ref-a', [...fit, ...held],
      Object.fromEntries(fieldIds.map(id => [id, { low: -8, high: 8 }]))));
  const meter = await vault.submitReference(plan,
    independentIntake(plan, 'secondary-meter', fullRanges,
      observedReadings(plan, [...fit, ...held], { level: 4 })));
  const reissued = await vault.reissue([biased.id], [review.id, meter.id]);
  assert.equal(reissued.issued, true);
  assert.notEqual(reissued.saved, original.saved);
  assert.deepEqual(reissued.card.references, [meter.id, review.id].sort());
  // 原卡仍可按当时的材料复查
  const oldCard = (await vault.useCard(original.saved)).card;
  const newCard = (await vault.useCard(reissued.saved)).card;
  assert.equal(oldCard.id, original.card.id);
  assert.equal(newCard.id, reissued.card.id);
  assert.equal(oldCard.references, undefined);
  assert.deepEqual(newCard.references, [meter.id, review.id].sort());
  // 两张卡编码规则相同：同一未改动帧的字节解读一致，差异在证据基础而非读法
  const biasedFrame = await vault.trial(biased.id, 'check-low');
  const oldView = translate(plan, oldCard, biasedFrame.payload);
  const newView = translate(plan, newCard, biasedFrame.payload);
  assert.equal(oldView.values.find(item => item.field === 'level').numerator,
    newView.values.find(item => item.field === 'level').numerator);
  const diff = readingDiff(plan, oldCard, newCard, biasedFrame.payload);
  assert.equal(diff.changed, false);
  assert.ok(diff.fields.every(row => row.kind === 'unchanged'));
  // 原卡按其当时的干净材料仍可逐帧复查
  const cleanFrame = await vault.trial(clean.id, 'check-low');
  assert.equal(translate(plan, oldCard, cleanFrame.payload).values
    .find(item => item.field === 'level').numerator, '-55');
  // 新卡的独立证据来源可在其核验记录中具体追溯到原始帧
  const audit = await vault.referenceAudit([biased.id], [review.id, meter.id]);
  const provenance = audit.referenceProvenance.find(row => row.probe === 'check-low');
  assert.deepEqual(provenance.independent, ['level', 'conductance', 'temperature'].sort());
  assert.deepEqual(provenance.suspect, ['level', 'conductance', 'temperature'].sort());
});

test('reissued cards round trip through export and import with their reference intakes', async t => {
  const root = await mkdtemp(join(tmpdir(), 'flowglass-ref-'));
  t.after(() => rm(root, { recursive: true, force: true }));
  const vault = new EvidenceArchive(join(root, 'vault'));
  const remote = new EvidenceArchive(join(root, 'remote'));
  const biased = await vault.submit(plan, biasedCapture({ level: 4 }));
  const review = await vault.submitReference(plan,
    suspectIntake(plan, 'precision-ref-a', [...fit, ...held],
      Object.fromEntries(fieldIds.map(id => [id, { low: -8, high: 8 }]))));
  // 独立仪表独立测得各工况的实际值（与偏差帧的编码一致）
  const observed = [...fit, ...held].map(id => ({
    probe: id,
    values: Object.fromEntries(fieldIds.map(field => {
      const value = plan.probes.find(probe => probe.id === id).reference[field];
      return [field, value === null ? null : value - (field === 'level' ? 4 : 0)];
    })),
  }));
  const meter = await vault.submitReference(plan,
    independentIntake(plan, 'secondary-meter', fullRanges, observed));
  const reissued = await vault.reissue([biased.id], [review.id, meter.id]);
  assert.equal(reissued.issued, true);
  const packet = await exportTransfer(vault, reissued.saved);
  assert.equal(packet.referenceSources.length, 2);
  assert.equal(verifyTransfer(packet).card.id, reissued.card.id);
  const imported = await importTransfer(remote, packet);
  assert.equal(imported.card, reissued.saved);
  assert.equal(imported.references, 2);
  assert.equal(imported.newReferences, 2);
  const again = await importTransfer(remote, packet);
  assert.equal(again.newReferences, 0);
  assert.equal(again.reusedCard, true);
  const stripped = structuredClone(packet);
  delete stripped.referenceSources;
  delete stripped.proof;
  let captured;
  try {
    verifyTransfer({ ...stripped, proof: fingerprint(stripped) });
  } catch (error) {
    captured = error;
  }
  assert.ok(captured, 'stripped package must be rejected');
  assert.equal(captured.code, 'TRANSFER_INTEGRITY');
  assert.match(captured.message, /missing its reference/);
});

test('legacy cards without references keep their original verification path', async t => {
  const root = await mkdtemp(join(tmpdir(), 'flowglass-ref-'));
  t.after(() => rm(root, { recursive: true, force: true }));
  const vault = new EvidenceArchive(join(root, 'archive'));
  const clean = await vault.submit(plan, synthetic(plan, [...fit, ...held]));
  const original = await vault.issue([clean.id]);
  const loaded = await vault.useCard(original.saved);
  assert.equal(loaded.card.references, undefined);
  const packet = await exportTransfer(vault, original.saved);
  assert.equal(packet.referenceSources, undefined);
});

test('conflicting independent readings and disjoint bias bands are rejected', () => {
  const review = suspectIntake(plan, 'precision-ref-a', fit,
    Object.fromEntries(fieldIds.map(id => [id, { low: -8, high: 8 }])));
  const narrow = suspectIntake(plan, 'precision-ref-b', fit,
    Object.fromEntries(fieldIds.map(id => [id, { low: 20, high: 30 }])));
  assert.throws(() => ledger([review, narrow]), { code: 'REFERENCE_CONFLICT', message: /bias bands/ });
  const meterA = independentIntake(plan, 'secondary-meter', fullRanges, plannedReadings(plan, held));
  const meterB = structuredClone(meterA);
  meterB.instrument = 'tertiary-meter';
  meterB.readings[0].values.level += 2;
  assert.throws(() => ledger([meterA, meterB]), { code: 'REFERENCE_CONFLICT', message: /conflict/ });
});

test('reference intake is bound to its plan and rejects unknown probes', () => {
  const intake = {
    ...independentIntake(plan, 'secondary-meter', fullRanges, plannedReadings(plan, held)),
    readings: [{ probe: 'not-planned', values: Object.fromEntries(fieldIds.map(id => [id, null])) }],
  };
  assert.throws(() => validateIntake(intake, plan), { code: 'INVALID_REFERENCE', message: /not in the plan/ });
  const foreign = independentIntake(plan, 'secondary-meter', fullRanges, plannedReadings(plan, held));
  foreign.plan = 'c'.repeat(64);
  assert.throws(() => validateIntake(foreign, plan), { code: 'PLAN_MISMATCH' });
});

test('relaxed minimums still gate on the number of independent settings', () => {
  const custom = validatePlanHelper(rawPlan({ minimum: { fit: 1, verify: 1 } }));
  const customSettings = new Map(custom.probes.map(probe => [probe.id, probe.settings]));
  const trialIds = ['zero', 'rise', 'check-low'];
  const capture = synthetic(custom, trialIds, 1, Object.fromEntries(trialIds.map(id =>
    [id, biasedPayload(customSettings.get(id), { level: 4 })])));
  const joinedCapture = combineRecords(custom, [capture]);
  const customFields = custom.fields.map(field => field.id);
  const review = suspectIntake(custom, 'precision-ref-a', trialIds,
    Object.fromEntries(customFields.map(id => [id, { low: -8, high: 8 }])));
  // 仅来源核验时：布局可接受但独立性不足，不可签发
  const blocked = reaudit(custom, joinedCapture,
    buildLedger(custom, [validateIntake(review, custom)]));
  assert.equal(blocked.layoutVerdict, 'acceptable');
  assert.equal(blocked.issuable, false);
  // 独立仪表按其有效范围独立测得各工况的实际值（与帧编码一致），覆盖拟合与保留
  const observed = trialIds.map(id => ({
    probe: id,
    values: Object.fromEntries(customFields.map(field => {
      const probe = custom.probes.find(item => item.id === id);
      const value = probe.reference[field];
      return [field, value === null ? null : value - (field === 'level' ? 4 : 0)];
    })),
  }));
  const meter = independentIntake(custom, 'secondary-meter', fullRanges, observed);
  const unblocked = reaudit(custom, joinedCapture,
    buildLedger(custom, [validateIntake(review, custom), validateIntake(meter, custom)]));
  assert.equal(unblocked.issuable, true);
  assert.equal(unblocked.independence.find(item => item.field === 'level').verifyIndependent, 1);
});
