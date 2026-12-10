import { analyze } from '../inference/solve.js';
import { interpreted } from '../inference/encoding.js';
import { check, digest, fingerprint, label } from '../protocol/rules.js';
import { payloadHex } from '../protocol/plan.js';
import { FRAME_MAX, HEADER_SIZE, readFrame } from '../protocol/wire.js';
import { bytesFromHex } from '../protocol/rules.js';
import { reaudit } from './reaudit.js';

export const CARD_LIMIT = 32 * 1024;

function material(plan, record, materials, layout, references = null) {
  return {
    schema: 1,
    ...record.identity,
    payloadBytes: plan.payloadBytes,
    materials,
    ...(references ? { references } : {}),
    trials: record.trials.map(trial => ({
      id: trial.id,
      role: trial.definition.role,
      witness: fingerprint(trial.frames),
    })),
    fields: layout.map(({ field, candidate }) => ({
      field,
      unit: plan.fields.find(item => item.id === field).unit,
      candidate,
    })),
  };
}

export function certify(plan, record, materials) {
  const evidence = analyze(plan, record);
  if (evidence.outcome !== 'qualified') {
    return { issued: false, outcome: evidence.outcome, search: evidence.search,
      shortages: evidence.shortages, validation: evidence.validation };
  }
  const data = material(plan, record, materials, evidence.layouts[0]);
  return { issued: true, card: { ...data, id: fingerprint(data) } };
}

export function reissueCertify(plan, record, materials, ledger, references) {
  check(Array.isArray(references) && references.length > 0 && references.length <= 32,
    'ARGUMENTS', 'reissue requires one or more reference intake identities');
  const evidence = reaudit(plan, record, ledger);
  if (!evidence.issuable) {
    return {
      issued: false,
      outcome: evidence.outcome,
      layoutVerdict: evidence.layoutVerdict,
      independence: evidence.independence,
      validation: evidence.validation,
      search: evidence.search,
      shortages: evidence.shortages,
    };
  }
  const data = material(plan, record, materials, evidence.layouts[0], [...references].sort());
  return { issued: true, card: { ...data, id: fingerprint(data) }, audit: evidence };
}

export function cardReferences(document) {
  if (!Object.hasOwn(document, 'references')) return [];
  check(Array.isArray(document.references) && document.references.length > 0 &&
    document.references.length <= 32, 'INVALID_CARD', 'reading card has an invalid reference index');
  return document.references.map(id => digest(id, 'card reference'));
}

export function cardMaterials(document) {
  const required = ['schema', 'device', 'build', 'plan', 'payloadBytes', 'materials', 'trials', 'fields', 'id'];
  check(document && typeof document === 'object' && !Array.isArray(document),
    'INVALID_DOCUMENT', 'reading card must be an object');
  const missing = required.filter(key => !Object.hasOwn(document, key));
  const extra = Object.keys(document).filter(key => !required.includes(key) && key !== 'references');
  check(!missing.length && !extra.length, 'INVALID_DOCUMENT',
    `reading card has missing fields [${missing}] and extra fields [${extra}]`);
  check(document.schema === 1, 'INVALID_CARD', 'unsupported card schema');
  label(document.device, 'card device');
  digest(document.id, 'card identity');
  digest(document.plan, 'card plan');
  digest(document.build, 'card build');
  check(Array.isArray(document.materials) && document.materials.length > 0 &&
    document.materials.length <= 32, 'INVALID_CARD', 'reading card has an invalid material index');
  return document.materials.map(id => digest(id, 'card material'));
}

export function verifyCard(document, expected) {
  check(expected.issued && fingerprint(document) === fingerprint(expected.card),
    'CARD_MISMATCH', 'card is not supported by the addressed calibration evidence');
  return expected.card;
}

export function translate(plan, card, raw) {
  const payload = payloadHex(raw, plan);
  return {
    card: card.id,
    device: card.device,
    build: card.build,
    values: card.fields.map(({ field, unit, candidate }) => ({
      field,
      unit,
      ...interpreted(payload, candidate),
    })),
  };
}

export function translateFrame(plan, card, input, expectedBuild) {
  digest(expectedBuild, 'observed build identity');
  check(expectedBuild === card.build, 'CARD_MISMATCH',
    'observed frame belongs to a different instrument build');
  const frame = readFrame(bytesFromHex(input, HEADER_SIZE + 4, FRAME_MAX, 'captured frame'));
  return {
    sequence: frame.seq,
    ...translate(plan, card, frame.payload.toString('hex')),
  };
}

function semanticFields(before, after) {
  const later = new Map(after.fields.map(field => [field.field, field]));
  const earlier = new Map(before.fields.map(field => [field.field, field]));
  const results = [];
  for (const name of [...new Set([...earlier.keys(), ...later.keys()])].sort()) {
    const a = earlier.get(name);
    const b = later.get(name);
    if (!a || !b) {
      results.push({ field: name, kind: a ? 'unavailable-on-candidate' : 'new-field' });
      continue;
    }
    if (a.unit !== b.unit) {
      results.push({ field: name, kind: 'different-units', before: a.unit, after: b.unit });
      continue;
    }
    const { id: ignoreA, ...before } = a.candidate;
    const { id: ignoreB, ...after } = b.candidate;
    const kind = fingerprint(before) === fingerprint(after) ? 'same-reading-rule' : 'reader-change';
    results.push({ field: name, kind, unit: a.unit, before, after });
  }
  return results;
}

export function compareCards(before, after) {
  check(before.device === after.device, 'CARD_MISMATCH', 'cards are for different instruments');
  const fields = semanticFields(before, after);
  const byteSizeChanges = before.payloadBytes !== after.payloadBytes;
  return {
    baseline: before.id,
    candidate: after.id,
    changedBuild: before.build !== after.build,
    byteSizeChanges,
    readerCompatible: !byteSizeChanges && fields.every(field => field.kind === 'same-reading-rule'),
    fields,
  };
}

export function readingDiff(plan, before, after, raw) {
  check(before.device === after.device, 'CARD_MISMATCH', 'cards are for different instruments');
  check(before.payloadBytes === after.payloadBytes, 'CARD_MISMATCH',
    'cards interpret payloads of different sizes');
  const payload = payloadHex(raw, plan);
  const earlier = new Map(translate(plan, before, raw).values.map(item => [item.field, item]));
  const later = new Map(translate(plan, after, raw).values.map(item => [item.field, item]));
  const fields = [];
  for (const name of [...new Set([...earlier.keys(), ...later.keys()])].sort()) {
    const a = earlier.get(name);
    const b = later.get(name);
    if (!a || !b) {
      fields.push({ field: name, kind: a ? 'unavailable-on-candidate' : 'new-field' });
      continue;
    }
    const same = a.numerator === b.numerator && a.denominator === b.denominator && a.raw === b.raw;
    fields.push({
      field: name,
      unit: a.unit,
      rawChanged: a.raw !== b.raw,
      before: { raw: a.raw, numerator: a.numerator, denominator: a.denominator },
      after: { raw: b.raw, numerator: b.numerator, denominator: b.denominator },
      kind: same ? 'unchanged' : 'reading-change',
    });
  }
  return {
    baseline: before.id,
    candidate: after.id,
    payload: payload.toString('hex'),
    changed: fields.some(field => field.kind === 'reading-change'),
    fields,
  };
}
