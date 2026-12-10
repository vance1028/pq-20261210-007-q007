import { check, digest, index, label, list, shape, unique } from './rules.js';
import { planIdentity } from './plan.js';

export const INTAKE_BYTES = 256 * 1024;
const READING_LIMIT = 64;
const SOURCE_LIMIT = 32;

function checkRange(span, context) {
  shape(span, ['low', 'high'], context);
  index(span.low, -1000000, 1000000, `${context} low`);
  index(span.high, -1000000, 1000000, `${context} high`);
  check(span.low <= span.high, 'INVALID_REFERENCE', `${context} low must not exceed high`);
  return span;
}

function checkBias(span, context) {
  checkRange(span, context);
  return span;
}

function readingEntry(item, probes, fieldIds) {
  shape(item, ['probe', 'values'], 'reference reading');
  const probeId = label(item.probe, 'reference probe');
  check(probes.has(probeId), 'INVALID_REFERENCE', `reference probe ${probeId} is not in the plan`);
  shape(item.values, fieldIds, 'reference reading values');
  for (const field of fieldIds) {
    const value = item.values[field];
    if (value !== null) index(value, -1000000, 1000000, `reference reading ${probeId}/${field}`);
  }
  return { probe: probeId, values: item.values };
}

export function validateIntake(document, plan) {
  const required = ['schema', 'plan', 'instrument', 'independent', 'ranges', 'readings'];
  check(document && typeof document === 'object' && !Array.isArray(document),
    'INVALID_DOCUMENT', 'reference intake must be an object');
  const missing = required.filter(key => !Object.hasOwn(document, key));
  const extra = Object.keys(document).filter(key => !required.includes(key) && key !== 'bias');
  check(!missing.length && !extra.length, 'INVALID_DOCUMENT',
    `reference intake has missing fields [${missing}] and extra fields [${extra}]`);
  check(document.schema === 1, 'INVALID_REFERENCE', 'only reference intake schema 1 is supported');
  digest(document.plan, 'reference plan identity');
  label(document.instrument, 'reference instrument');
  check(typeof document.independent === 'boolean', 'INVALID_REFERENCE',
    'reference intake independence flag must be a boolean');
  const fieldIds = plan.fields.map(field => field.id);
  shape(document.ranges, fieldIds, 'reference ranges');
  for (const field of fieldIds) checkRange(document.ranges[field], `range ${field}`);
  const probes = new Map(plan.probes.map(probe => [probe.id, probe]));
  const readings = list(document.readings, 1, READING_LIMIT, 'reference readings')
    .map(item => readingEntry(item, probes, fieldIds));
  unique(readings, item => item.probe, 'reference probe reading');
  check(document.plan === planIdentity(plan), 'PLAN_MISMATCH',
    'reference intake belongs to another calibration plan');
  const normalized = {
    schema: 1,
    plan: document.plan,
    instrument: document.instrument,
    independent: document.independent,
    ranges: document.ranges,
    readings,
  };
  const bias = {};
  if (!document.independent) {
    check(Object.hasOwn(document, 'bias'), 'INVALID_REFERENCE',
      'a source review must declare its suspected batch bias band');
    shape(document.bias, fieldIds, 'reference bias band');
    for (const field of fieldIds) bias[field] = checkBias(document.bias[field], `bias ${field}`);
    normalized.bias = bias;
    for (const entry of readings) {
      for (const field of fieldIds) {
        const planned = probes.get(entry.probe).reference[field];
        check(entry.values[field] === planned, 'REFERENCE_CONFLICT',
          `source review for ${document.instrument} disagrees with the planned reference at ${entry.probe}/${field}`);
      }
    }
  } else {
    check(!Object.hasOwn(document, 'bias'), 'INVALID_REFERENCE',
      'an independent instrument intake cannot carry a batch bias band');
    for (const entry of readings) {
      for (const field of fieldIds) {
        const value = entry.values[field];
        if (value === null) continue;
        const span = normalized.ranges[field];
        check(value >= span.low && value <= span.high, 'OUT_OF_SCOPE',
          `instrument ${document.instrument} reading ${value} for ${field} at ${entry.probe} ` +
          `is outside its effective range [${span.low}, ${span.high}]`);
      }
    }
  }
  return normalized;
}

function intersectBias(bands, field) {
  const low = Math.max(...bands.map(band => band.low));
  const high = Math.min(...bands.map(band => band.high));
  check(low <= high, 'REFERENCE_CONFLICT', `suspected bias bands for ${field} do not intersect`);
  return { low, high };
}

export function buildLedger(plan, intakes) {
  list(intakes, 1, SOURCE_LIMIT, 'reference intakes');
  const fieldIds = plan.fields.map(field => field.id);
  const probes = new Map(plan.probes.map(probe => [probe.id, probe]));
  const byProbe = new Map();
  const suspectBias = {};
  const instruments = [];
  for (const intake of intakes) {
    instruments.push({
      instrument: intake.instrument,
      independent: intake.independent,
      ranges: intake.ranges,
      probes: intake.readings.map(entry => entry.probe),
    });
    if (!intake.independent) {
      for (const field of fieldIds) {
        const previous = suspectBias[field];
        suspectBias[field] = previous
          ? intersectBias([previous, intake.bias[field]], field)
          : { ...intake.bias[field] };
      }
    }
    for (const entry of intake.readings) {
      const cell = byProbe.get(entry.probe) ?? { independent: new Map(), suspect: new Map() };
      const table = intake.independent ? cell.independent : cell.suspect;
      for (const field of fieldIds) {
        const value = entry.values[field];
        if (value === null) continue;
        const previous = table.get(field);
        check(previous === undefined || previous === value, 'REFERENCE_CONFLICT',
          `${intake.independent ? 'independent' : 'suspect'} readings conflict at ${entry.probe}/${field}`);
        table.set(field, value);
      }
      byProbe.set(entry.probe, cell);
    }
  }
  const fields = new Map();
  for (const field of fieldIds) {
    const independentRange = { low: null, high: null };
    const independentInstruments = new Set();
    const suspectInstruments = new Set();
    fields.set(field, { independentRange, independentInstruments, suspectInstruments });
  }
  for (const intake of intakes) {
    for (const entry of intake.readings) {
      for (const field of fieldIds) {
        if (entry.values[field] === null) continue;
        const target = fields.get(field);
        if (intake.independent) {
          target.independentInstruments.add(intake.instrument);
          const span = intake.ranges[field];
          target.independentRange.low = target.independentRange.low === null ? span.low :
            Math.min(target.independentRange.low, span.low);
          target.independentRange.high = target.independentRange.high === null ? span.high :
            Math.max(target.independentRange.high, span.high);
        } else {
          target.suspectInstruments.add(intake.instrument);
        }
      }
    }
  }
  return {
    planId: planIdentity(plan),
    instruments,
    bias: suspectBias,
    byProbe,
    probes,
    fieldIds,
    independentRange: Object.fromEntries([...fields].map(([field, item]) => [field, item.independentRange])),
    independentInstruments: Object.fromEntries([...fields].map(
      ([field, item]) => [field, [...item.independentInstruments].sort()])),
    suspectInstruments: Object.fromEntries([...fields].map(
      ([field, item]) => [field, [...item.suspectInstruments].sort()])),
  };
}

export function independentValue(ledger, probeId, field) {
  const cell = ledger.byProbe.get(probeId);
  return cell?.independent.get(field) ?? null;
}

export function suspectValue(ledger, probeId, field) {
  const cell = ledger.byProbe.get(probeId);
  return cell?.suspect.get(field) ?? null;
}

export function biasBand(ledger, field) {
  return ledger.bias[field] ?? null;
}
