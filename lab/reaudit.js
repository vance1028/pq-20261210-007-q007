import { geometry, numerator, rawValue } from '../inference/encoding.js';
import { enumerateLayouts } from '../inference/solve.js';
import { settingsKey } from '../protocol/coverage.js';
import { biasBand, independentValue, suspectValue } from '../protocol/references.js';

const REJECTION_EXAMPLES = 3;

function gcd(a, b) {
  a = a < 0n ? -a : a;
  b = b < 0n ? -b : b;
  while (b) [a, b] = [b, a % b];
  return a;
}

function fraction(value, denominator) {
  const divisor = gcd(value, denominator);
  return { numerator: (value / divisor).toString(), denominator: (denominator / divisor).toString() };
}

function bandScaled(band, denominator) {
  if (!band) return null;
  return { low: BigInt(band.low) * denominator, high: BigInt(band.high) * denominator };
}

function classify(samples, band, hardFailure) {
  if (hardFailure) return 'rejected';
  if (!samples.length) return 'unobserved';
  const first = samples[0].implied;
  const same = samples.every(sample => sample.implied === first);
  if (same) {
    if (first === 0n) return 'exact';
    if (band && first >= band.low && first <= band.high) return 'common-bias';
    return 'rejected';
  }
  if (band && samples.every(sample => sample.implied >= band.low && sample.implied <= band.high)) {
    return 'bounded';
  }
  return 'rejected';
}

function fieldTrials(record, ledger, field) {
  return record.trials.filter(trial =>
    trial.definition.reference[field] !== null ||
    independentValue(ledger, trial.id, field) !== null ||
    suspectValue(ledger, trial.id, field) !== null);
}

function evaluateCandidate(fieldDefinition, candidate, trials, ledger) {
  const field = fieldDefinition.id;
  const denominator = BigInt(candidate.scaleDen);
  const band = bandScaled(biasBand(ledger, field), denominator);
  const independentMisses = [];
  const samples = [];
  for (const trial of trials) {
    const scaled = numerator(rawValue(trial.payload, candidate), candidate);
    const independent = independentValue(ledger, trial.id, field);
    if (independent !== null && scaled !== BigInt(independent) * denominator) {
      independentMisses.push({ trial: trial.id, expected: independent, scaled: scaled.toString() });
    }
    const planned = trial.definition.reference[field];
    const suspect = suspectValue(ledger, trial.id, field) ??
      (planned !== null && planned !== undefined ? planned : null);
    if (suspect !== null) {
      samples.push({ trial: trial.id, role: trial.definition.role,
        implied: BigInt(suspect) * denominator - scaled, scaled: scaled.toString() });
    }
  }
  const verdict = classify(samples, band, independentMisses.length > 0);
  return { denominator, samples, independentMisses, verdict };
}

function calibrateField(plan, record, ledger, field) {
  const fitting = fieldTrials(record, ledger, field.id)
    .filter(trial => trial.definition.role !== 'verify');
  const viable = [];
  const boundedOnly = [];
  const rejected = [];
  const details = new Map();
  for (const candidate of field.candidates) {
    const evaluation = evaluateCandidate(field, candidate, fitting, ledger);
    const limited = evaluation.samples.slice(0, REJECTION_EXAMPLES).map(sample => ({
      trial: sample.trial, implied: fraction(sample.implied, evaluation.denominator),
    }));
    const entry = {
      candidate: candidate.id,
      verdict: evaluation.verdict,
      impliedBias: evaluation.samples.length && evaluation.samples.every(s => s.implied === evaluation.samples[0].implied)
        ? fraction(evaluation.samples[0].implied, evaluation.denominator) : null,
      boundedTrials: limited,
      independentMisses: evaluation.independentMisses.slice(0, REJECTION_EXAMPLES),
    };
    details.set(candidate.id, entry);
    if (evaluation.verdict === 'rejected' || evaluation.verdict === 'unobserved') {
      rejected.push({ candidate: candidate.id, reason: evaluation.verdict,
        examples: entry.independentMisses, outOfBand: limited });
    } else if (evaluation.verdict === 'bounded') {
      boundedOnly.push(entry);
    } else {
      viable.push({ ...entry, candidate, mask: geometry(candidate).mask });
    }
  }
  return { id: field.id, fit: new Set(fitting.map(trial => settingsKey(trial.definition))).size,
    viable, boundedOnly, rejected, details };
}

function verifyLayout(plan, record, ledger, layout) {
  const coverage = new Map(layout.map(member => [member.field, 0]));
  const independentCoverage = new Map(layout.map(member => [member.field, 0]));
  const mismatches = [];
  const relaxed = [];
  for (const member of layout) {
    const field = plan.fields.find(item => item.id === member.field);
    const verifyTrials = fieldTrials(record, ledger, field.id)
      .filter(trial => trial.definition.role === 'verify');
    const evaluation = evaluateCandidate(field, member.candidate, verifyTrials, ledger);
    for (const trial of verifyTrials) coverage.set(member.field, coverage.get(member.field) + 1);
    const independentTrials = verifyTrials.filter(trial =>
      independentValue(ledger, trial.id, field.id) !== null);
    for (const trial of independentTrials) {
      independentCoverage.set(member.field, independentCoverage.get(member.field) + 1);
    }
    for (const miss of evaluation.independentMisses) {
      mismatches.push({ field: member.field, candidate: member.candidate.id, ...miss,
        source: 'independent' });
    }
    if (evaluation.verdict === 'rejected') {
      mismatches.push({ field: member.field, candidate: member.candidate.id,
        reason: 'bias-band-exceeded', samples: evaluation.samples.slice(0, REJECTION_EXAMPLES)
          .map(sample => ({ trial: sample.trial,
            implied: fraction(sample.implied, evaluation.denominator) })) });
    } else if (evaluation.verdict === 'common-bias' || evaluation.verdict === 'bounded') {
      relaxed.push({ field: member.field, verdict: evaluation.verdict,
        samples: evaluation.samples.map(sample => ({ trial: sample.trial,
          implied: fraction(sample.implied, evaluation.denominator) })) });
    }
  }
  return {
    coverage: Object.fromEntries(coverage),
    independentCoverage: Object.fromEntries(independentCoverage),
    mismatches,
    relaxed,
  };
}

function independentSettingCount(record, ledger, fieldId, role) {
  const settings = new Set();
  for (const trial of record.trials) {
    if ((trial.definition.role === 'verify') !== (role === 'verify')) continue;
    if (independentValue(ledger, trial.id, fieldId) !== null) {
      settings.add(settingsKey(trial.definition));
    }
  }
  return settings.size;
}

function knownSettingCount(record, fieldId, role) {
  const settings = new Set();
  for (const trial of record.trials) {
    if ((trial.definition.role === 'verify') !== (role === 'verify')) continue;
    if (trial.definition.reference[fieldId] !== null) settings.add(settingsKey(trial.definition));
  }
  return settings.size;
}

function provenance(record, ledger) {
  return record.trials.map(trial => {
    const cell = ledger.byProbe.get(trial.id);
    return {
      probe: trial.id,
      role: trial.definition.role,
      settings: settingsKey(trial.definition),
      independent: cell ? [...cell.independent.keys()] : [],
      suspect: cell ? [...cell.suspect.keys()] : [],
    };
  });
}

export function reaudit(plan, record, ledger) {
  const domains = plan.fields.map(field => calibrateField(plan, record, ledger, field));
  const search = enumerateLayouts(domains);
  const includedProbes = record.trials.map(trial => ({ id: trial.id, role: trial.definition.role }));
  const shortages = domains.flatMap(domain => {
    const needs = [];
    if (domain.fit < plan.minimum.fit) {
      needs.push({ field: domain.id, role: 'fit', observed: domain.fit, need: plan.minimum.fit });
    }
    const held = knownSettingCount(record, domain.id, 'verify');
    if (held < plan.minimum.verify) {
      needs.push({ field: domain.id, role: 'verify', observed: held, need: plan.minimum.verify });
    }
    return needs;
  });
  let outcome;
  if (!search.complete) outcome = 'search-limited';
  else if (!search.layouts.length) outcome = 'inconsistent';
  else if (search.layouts.length > 1) outcome = 'ambiguous';
  else outcome = 'unique-layout';
  const unique = outcome === 'unique-layout' ? search.layouts[0] : null;
  const validation = unique ? verifyLayout(plan, record, ledger, unique) : null;
  const layoutVerdict = !unique ? 'not-unique' :
    validation.mismatches.length ? 'verification-failed' : 'acceptable';
  const independence = domains.map(domain => {
    const fitIndependent = independentSettingCount(record, ledger, domain.id, 'fit');
    const verifyIndependent = independentSettingCount(record, ledger, domain.id, 'verify');
    const chosen = unique?.find(member => member.field === domain.id)?.candidate.id ?? null;
    const chosenDetail = chosen ? domain.details.get(chosen) : null;
    const boundedChosen = chosenDetail?.verdict === 'bounded';
    const reasons = [];
    if (fitIndependent < plan.minimum.fit) {
      reasons.push({ field: domain.id, role: 'fit', independent: fitIndependent, need: plan.minimum.fit });
    }
    if (verifyIndependent < plan.minimum.verify) {
      reasons.push({ field: domain.id, role: 'verify', independent: verifyIndependent, need: plan.minimum.verify });
    }
    if (boundedChosen) reasons.push({ field: domain.id, role: 'bounded-only' });
    return {
      field: domain.id,
      fitIndependent,
      verifyIndependent,
      independentRange: ledger.independentRange[domain.id],
      independentInstruments: ledger.independentInstruments[domain.id],
      suspectInstruments: ledger.suspectInstruments[domain.id],
      boundedChosen,
      sufficient: !reasons.length,
      reasons,
    };
  });
  const issuable = layoutVerdict === 'acceptable' && independence.every(item => item.sufficient);
  if (unique && layoutVerdict === 'acceptable' && !issuable) outcome = 'independence-limited';
  else if (unique && layoutVerdict === 'verification-failed') outcome = 'verification-failed';
  return {
    outcome,
    layoutVerdict,
    issuable,
    identity: record.identity,
    probeCost: record.cost,
    includedProbes,
    instruments: ledger.instruments,
    biasBands: ledger.bias,
    fields: domains.map(domain => ({
      id: domain.id,
      fit: domain.fit,
      surviving: domain.viable.map(item => ({ candidate: item.candidate.id, verdict: item.verdict,
        impliedBias: item.impliedBias })),
      boundedOnly: domain.boundedOnly.map(item => ({ candidate: item.candidate,
        impliedBias: item.impliedBias, boundedTrials: item.boundedTrials })),
      rejected: domain.rejected,
    })),
    layouts: search.layouts,
    search: { complete: search.complete, visits: search.visits, overlaps: search.overlaps,
      peakDepth: search.peakDepth, layoutCount: search.layouts.length },
    shortages,
    independence,
    validation,
    referenceProvenance: provenance(record, ledger),
  };
}
