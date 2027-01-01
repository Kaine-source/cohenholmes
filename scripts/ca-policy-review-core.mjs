// Conditional Access Policy Set Reviewer - core analysis logic.
//
// This file has no import/export statements and never touches the DOM, on purpose:
// it is meant to run unmodified in two places. First, as a plain Node script for
// regression testing (`node scripts/ca-policy-review-core.mjs --self-test`). Second,
// spliced byte-for-byte into src/pages/ca-policy-reviewer.astro's inline <script> at
// build time, so the page's Content Security Policy can hash-lock it and the logic
// that ships is provably the same logic the self-test exercised - no separate copy
// to drift out of sync.
//
// Everything here is deliberately conservative about what it claims. A pasted policy
// export is incomplete almost by definition (group membership, nested groups, dynamic
// group rules, risk signals and named-location contents all live in the tenant, not in
// the JSON) - so findings are split into confirmed gaps (nothing in the data could
// satisfy the check) and caveats (something looks like it might satisfy the check, but
// a condition this tool can't fully evaluate means it's worth a second look, not a
// verdict either way).

const MAX_INPUT_CHARS = 5_000_000;
const MAX_POLICIES = 2000;
const MAX_POLICIES_FOR_OVERLAP = 300;

// Microsoft's four built-in authentication strengths have fixed, well-known ids across
// every tenant. The three here are each MFA-or-stronger by definition - recognising them
// is safe. Anything else (a custom strength, or an id Microsoft adds later that we don't
// know about) could require a single factor or ten - its real definition lives in a
// separate Graph resource (authenticationStrengthPolicies) that isn't in this export, so
// it's never assumed to satisfy MFA. See "unknown" handling below.
const AUTH_STRENGTH_NAMES = {
  '00000000-0000-0000-0000-000000000002': 'Multifactor authentication',
  '00000000-0000-0000-0000-000000000003': 'Passwordless MFA',
  '00000000-0000-0000-0000-000000000004': 'Phishing-resistant MFA',
};

// grantControls.authenticationStrength carries an id two different ways depending on
// where the JSON came from: a live Graph GET expands it to an object ({ id, displayName,
// ... }); the CA Builder tool on this site (and any hand-written POST/PATCH body) instead
// writes the Graph "bind" form, authenticationStrength@odata.bind, a URL ending in the id.
function extractAuthStrengthId(grant) {
  if (!grant) return null;
  if (grant.authenticationStrength && typeof grant.authenticationStrength === 'object') {
    return grant.authenticationStrength.id || null;
  }
  const bind = grant['authenticationStrength@odata.bind'];
  if (typeof bind === 'string' && bind) {
    const segments = bind.split('/');
    return segments[segments.length - 1] || null;
  }
  return null;
}

function normArr(x) {
  if (Array.isArray(x)) return x;
  if (x === null || x === undefined) return [];
  return [x];
}

function sortedEqual(a, b) {
  if (a.length !== b.length) return false;
  const as = [...a].sort();
  const bs = [...b].sort();
  return as.every((v, i) => v === bs[i]);
}

function looksLikePolicy(raw) {
  if (!raw || typeof raw !== 'object' || Array.isArray(raw)) return false;
  return 'conditions' in raw || 'grantControls' in raw || 'sessionControls' in raw || 'displayName' in raw || 'state' in raw;
}

function isNonEmptyValue(v) {
  if (v === null || v === undefined) return false;
  if (Array.isArray(v)) return v.length > 0;
  if (typeof v === 'object') return Object.keys(v).length > 0;
  if (typeof v === 'string') return v.length > 0;
  return !!v;
}

// Everything under conditions/conditions.applications this tool actually reads into
// normalisePolicy's output. Anything else present and non-empty - an applicationFilter,
// conditions.clientApplications (workload-identity/service-principal targeting, a whole
// separate scope dimension from conditions.users), conditions.insiderRiskLevels,
// conditions.authenticationFlows, or any future Graph field - could narrow, broaden or
// otherwise change what a policy actually covers in a way this tool's includeUsers/
// includeApps-based reasoning can't see. Better to say so than to quietly reason from an
// incomplete picture.
const RECOGNIZED_CONDITION_KEYS = new Set(['users', 'applications', 'clientAppTypes', 'platforms', 'locations', 'signInRiskLevels', 'userRiskLevels', 'devices']);
const RECOGNIZED_APPLICATION_KEYS = new Set(['includeApplications', 'excludeApplications', 'includeUserActions', 'includeAuthenticationContextClassReferences']);

function unsupportedConditionKeys(raw) {
  const conditions = raw.conditions || {};
  const keys = [];
  for (const key of Object.keys(conditions)) {
    if (!RECOGNIZED_CONDITION_KEYS.has(key) && isNonEmptyValue(conditions[key])) keys.push(`conditions.${key}`);
  }
  const apps = conditions.applications || {};
  for (const key of Object.keys(apps)) {
    if (!RECOGNIZED_APPLICATION_KEYS.has(key) && isNonEmptyValue(apps[key])) keys.push(`conditions.applications.${key}`);
  }
  return keys;
}

function normalisePolicy(raw, index) {
  const conditions = raw.conditions || {};
  const users = conditions.users || {};
  const apps = conditions.applications || {};
  const platforms = conditions.platforms || {};
  const locations = conditions.locations || {};
  const devices = conditions.devices || {};
  const grant = raw.grantControls || {};
  return {
    id: raw.id || `(no id, item ${index + 1})`,
    name: raw.displayName || `(untitled policy, item ${index + 1})`,
    state: raw.state || 'unknown',
    includeUsers: normArr(users.includeUsers),
    excludeUsers: normArr(users.excludeUsers),
    includeGroups: normArr(users.includeGroups),
    excludeGroups: normArr(users.excludeGroups),
    includeRoles: normArr(users.includeRoles),
    excludeRoles: normArr(users.excludeRoles),
    includeGuests: normArr(users.includeGuestsOrExternalUsers),
    excludeGuests: normArr(users.excludeGuestsOrExternalUsers),
    includeApps: normArr(apps.includeApplications),
    excludeApps: normArr(apps.excludeApplications),
    clientAppTypes: normArr(conditions.clientAppTypes),
    includePlatforms: normArr(platforms.includePlatforms),
    excludePlatforms: normArr(platforms.excludePlatforms),
    includeLocations: normArr(locations.includeLocations),
    excludeLocations: normArr(locations.excludeLocations),
    signInRisk: normArr(conditions.signInRiskLevels),
    userRisk: normArr(conditions.userRiskLevels),
    hasDeviceFilter: !!(devices.deviceFilter && devices.deviceFilter.rule),
    grantOperator: grant.operator || null,
    grantControls: normArr(grant.builtInControls),
    authStrengthId: extractAuthStrengthId(grant),
    hasSessionControls: !!(raw.sessionControls && Object.keys(raw.sessionControls).length),
    looksIncomplete: !looksLikePolicy(raw),
    unsupportedConditions: unsupportedConditionKeys(raw),
  };
}

// Parses the pasted text into a list of raw policy objects plus any top-level
// warnings about the shape of the export itself (pagination, wrong envelope shape).
// Throws only for input that can't be read as policies at all.
function parseInput(text) {
  if (typeof text !== 'string') throw new Error('Expected a string of pasted JSON.');
  if (text.length > MAX_INPUT_CHARS) {
    throw new Error(
      `That's ${(text.length / 1_000_000).toFixed(1)}MB of text - over this tool's ${MAX_INPUT_CHARS / 1_000_000}MB limit. Paste a smaller export (e.g. split by policy state, or drop unrelated fields).`,
    );
  }

  let data;
  try {
    data = JSON.parse(text);
  } catch (e) {
    throw new Error("That isn't valid JSON - " + e.message);
  }

  const topWarnings = [];
  let list;

  if (Array.isArray(data)) {
    list = data;
  } else if (data && typeof data === 'object' && Array.isArray(data.value)) {
    list = data.value;
    if (data['@odata.nextLink']) {
      topWarnings.push(
        'This export has an @odata.nextLink \u2014 there are more policies on another page beyond what\u2019s pasted here. Fetch every page and combine them before relying on this report; everything below only reflects the policies actually pasted.',
      );
    }
  } else if (data && typeof data === 'object' && ('@odata.context' in data || '@odata.nextLink' in data)) {
    // Looks like a Graph response envelope, but without a usable `value` array -
    // treating it as a single policy would be actively misleading.
    throw new Error(
      'This looks like a Graph API response envelope (it has an @odata.* key) but no `value` array of policies was found inside it. Paste the envelope\u2019s `value` array, or the whole envelope, not a partial fragment.',
    );
  } else if (data && typeof data === 'object') {
    list = [data];
  } else {
    throw new Error('Expected a policy object, a bare array of policies, or a { "value": [...] } response.');
  }

  if (list.length === 0) throw new Error('No policies found in the pasted JSON.');
  if (list.length > MAX_POLICIES) {
    throw new Error(`${list.length} policies is over this tool's ${MAX_POLICIES}-policy limit. Paste a smaller set (e.g. one state at a time).`);
  }

  const policies = list.map(normalisePolicy);
  const incompleteCount = policies.filter((p) => p.looksIncomplete).length;
  if (incompleteCount > 0) {
    topWarnings.push(
      `${incompleteCount} item(s) in this export don\u2019t have any field this tool recognises as part of a Conditional Access policy (conditions, grantControls, sessionControls, displayName or state). They\u2019re included below as-is, but check the export wasn\u2019t truncated or reshaped before pasting.`,
    );
  }

  return { policies, topWarnings };
}

function includesAllUsers(p) { return p.includeUsers.includes('All'); }
function includesAllApps(p) { return p.includeApps.includes('All'); }
function isBlock(p) { return p.grantControls.includes('block'); }

// A plain `id in AUTH_STRENGTH_NAMES` check walks the whole prototype chain, not just
// AUTH_STRENGTH_NAMES' own entries - an id of 'toString', 'constructor' or any other
// Object.prototype member would wrongly read as "recognised" and grant MFA-equivalent
// credit it never earned. hasOwnProperty is immune to that; use it everywhere instead.
function isKnownAuthStrengthId(id) {
  return typeof id === 'string' && Object.prototype.hasOwnProperty.call(AUTH_STRENGTH_NAMES, id);
}
function hasRecognizedAuthStrength(p) { return p.authStrengthId !== null && isKnownAuthStrengthId(p.authStrengthId); }
function hasUnrecognizedAuthStrength(p) { return p.authStrengthId !== null && !isKnownAuthStrengthId(p.authStrengthId); }

// The full set of distinct things this policy's grant side could be satisfied by -
// builtInControls plus authenticationStrength (recognised or not, as its own token),
// since Graph can combine either kind under the same operator. Used to work out
// whether any one of them is actually guaranteed (see isHardControl below) and
// whether a policy is a no-op (nothing in this list and no session controls).
function allControlTokens(p) {
  const tokens = [...p.grantControls];
  if (p.authStrengthId) tokens.push('authStrength');
  return tokens;
}

// A control is only a *guarantee* if there's no OR-alternative that lets someone in
// without it. A single control (any operator) is a guarantee; multiple controls under
// AND are each a guarantee; multiple controls under OR are alternatives - satisfying
// any one of them is enough, so none of them individually is guaranteed. `control` is
// either a builtInControls value, or the literal 'authStrength' sentinel meaning "a
// *recognised* strong authentication strength" - an unrecognised one never counts as
// a guarantee of anything, since its real requirement isn't in this export.
function isHardControl(p, control) {
  const tokens = allControlTokens(p);
  const has = control === 'authStrength' ? tokens.includes('authStrength') && hasRecognizedAuthStrength(p) : tokens.includes(control);
  if (!has) return false;
  if (tokens.length === 1) return true;
  return p.grantOperator === 'AND';
}
function isSoftControl(p, control) {
  const tokens = allControlTokens(p);
  const has = control === 'authStrength' ? tokens.includes('authStrength') && hasRecognizedAuthStrength(p) : tokens.includes(control);
  return has && tokens.length > 1 && p.grantOperator !== 'AND';
}

function requiresMfaHard(p) { return isHardControl(p, 'mfa') || isHardControl(p, 'authStrength'); }
function requiresMfaSoft(p) { return isSoftControl(p, 'mfa') || isSoftControl(p, 'authStrength'); }
function requiresDeviceHard(p) { return isHardControl(p, 'compliantDevice') || isHardControl(p, 'domainJoinedDevice'); }
function requiresAppAssuranceHard(p) { return isHardControl(p, 'compliantApplication') || isHardControl(p, 'approvedApplication'); }
function targetsRoles(p) { return p.includeRoles.length > 0; }

const LEGACY_AUTH_TYPES = ['exchangeActiveSync', 'other'];
function legacyAuthTypesBlocked(p) {
  if (!isBlock(p)) return [];
  // 'all' in Graph's clientAppTypes enum means every client type, which necessarily
  // includes both legacy types even though neither literal string appears in the array.
  if (p.clientAppTypes.includes('all')) return [...LEGACY_AUTH_TYPES];
  return LEGACY_AUTH_TYPES.filter((t) => p.clientAppTypes.includes(t));
}

// Conditions that narrow an otherwise "all users, all apps" claim, beyond what the
// headline users/apps scope suggests. Reported as caveats, not gaps - they don't mean
// the policy is wrong, just that "all users/all apps" isn't the whole story.
function scopeNarrowingNotes(p) {
  const notes = [];
  if (p.clientAppTypes.length && !p.clientAppTypes.includes('all')) {
    notes.push(`client app types are limited to ${p.clientAppTypes.join(', ')}, not all`);
  }
  if (p.includePlatforms.length && !p.includePlatforms.includes('all')) {
    notes.push(`platforms are limited to ${p.includePlatforms.join(', ')}`);
  }
  if (p.excludePlatforms.length) {
    notes.push(`excludes platform(s) ${p.excludePlatforms.join(', ')}`);
  }
  if (p.includeLocations.length && !p.includeLocations.includes('All')) {
    notes.push(`locations are limited to ${p.includeLocations.join(', ')}`);
  }
  if (p.excludeLocations.length) {
    notes.push(`excludes location(s) ${p.excludeLocations.join(', ')}`);
  }
  if (p.signInRisk.length || p.userRisk.length) {
    notes.push('it only applies at specific sign-in/user risk levels');
  }
  if (p.hasDeviceFilter) {
    notes.push('it has a device filter rule this tool can\u2019t evaluate');
  }
  if (p.unsupportedConditions.length) {
    notes.push(
      `it also sets ${p.unsupportedConditions.join(', ')}, which this tool doesn\u2019t parse \u2014 treat the scope shown here as potentially narrower or different, not confirmed`,
    );
  }
  return notes;
}

function exclusionNote(p) {
  const identity = [...p.excludeUsers, ...p.excludeGroups, ...p.excludeRoles, ...p.excludeGuests];
  const parts = [];
  if (identity.length) {
    parts.push(`excludes ${identity.length} id(s) (${identity.join(', ')})`);
  }
  if (p.excludeApps.length) {
    parts.push(`excludes ${p.excludeApps.length} app(s) (${p.excludeApps.join(', ')}) from its scope`);
  }
  if (parts.length === 0) return null;
  return parts.join('; ') + ' \u2014 confirm that\u2019s a deliberate, narrow exception';
}

// For a policy credited with satisfying an "all users / all apps"-style baseline,
// notes when its REAL scope is actually narrower than that - e.g. legacy-auth
// blocking is only meaningful tenant-wide if it isn't quietly limited to one user
// and one app. Returns null when the policy genuinely covers all users and all apps.
function userAppScopeNote(p) {
  if (includesAllUsers(p) && includesAllApps(p)) return null;
  const userBits = [];
  if (!includesAllUsers(p)) {
    if (p.includeUsers.length) userBits.push(`${p.includeUsers.length} named user(s)`);
    if (p.includeGroups.length) userBits.push(`${p.includeGroups.length} group(s)`);
    if (p.includeRoles.length) userBits.push(`${p.includeRoles.length} role(s)`);
    if (userBits.length === 0) userBits.push('no users at all (per this export)');
  }
  const appBits = [];
  if (!includesAllApps(p)) {
    appBits.push(p.includeApps.length ? `${p.includeApps.length} named app(s)` : 'no apps at all (per this export)');
  }
  const scope = [...userBits, ...appBits].join(' and ');
  return `it only targets ${scope} (not "All") \u2014 this is nowhere near tenant-wide coverage by itself`;
}

function setOverlaps(a, b) { return a.some((v) => b.includes(v)); }
function usersOverlap(a, b) {
  if (includesAllUsers(a) || includesAllUsers(b)) return true;
  return setOverlaps(a.includeUsers, b.includeUsers) || setOverlaps(a.includeGroups, b.includeGroups) || setOverlaps(a.includeRoles, b.includeRoles);
}
function appsOverlap(a, b) {
  if (includesAllApps(a) || includesAllApps(b)) return true;
  return setOverlaps(a.includeApps, b.includeApps);
}

function controlSummary(p) {
  if (isBlock(p)) return 'block';
  const parts = [...p.grantControls];
  if (p.authStrengthId) {
    parts.push(
      hasRecognizedAuthStrength(p)
        ? `authentication strength (${AUTH_STRENGTH_NAMES[p.authStrengthId]})`
        : `authentication strength (unrecognised id ${p.authStrengthId})`,
    );
  }
  if (parts.length) return parts.join(p.grantOperator === 'AND' ? ' + ' : ' or ');
  if (p.hasSessionControls) return 'session controls only, no grant requirement';
  return 'no grant or session controls';
}

function sameControls(a, b) {
  if (a.grantOperator !== b.grantOperator) return false;
  if (a.authStrengthId !== b.authStrengthId) return false;
  return sortedEqual(a.grantControls, b.grantControls);
}

// Conditions beyond users/apps/grant-controls that, if they differ, mean two policies
// over the same scope are NOT actually redundant - they apply to different contexts.
function conditionsRoughlyMatch(a, b) {
  if (a.hasDeviceFilter || b.hasDeviceFilter) return false; // can't compare an opaque filter rule
  if (a.unsupportedConditions.length || b.unsupportedConditions.length) return false; // ditto for an applicationFilter, clientApplications, etc.
  return (
    sortedEqual(a.clientAppTypes, b.clientAppTypes) &&
    sortedEqual(a.includePlatforms, b.includePlatforms) &&
    sortedEqual(a.excludePlatforms, b.excludePlatforms) &&
    sortedEqual(a.includeLocations, b.includeLocations) &&
    sortedEqual(a.excludeLocations, b.excludeLocations) &&
    sortedEqual(a.signInRisk, b.signInRisk) &&
    sortedEqual(a.userRisk, b.userRisk)
  );
}

function conditionDifferenceNote(a, b) {
  const dims = [];
  if (a.hasDeviceFilter || b.hasDeviceFilter) dims.push('a device filter rule this tool can\u2019t compare');
  if (a.unsupportedConditions.length || b.unsupportedConditions.length) dims.push('conditions this tool doesn\u2019t parse');
  if (!sortedEqual(a.clientAppTypes, b.clientAppTypes)) dims.push('client app types');
  if (!sortedEqual(a.includePlatforms, b.includePlatforms) || !sortedEqual(a.excludePlatforms, b.excludePlatforms)) dims.push('platforms');
  if (!sortedEqual(a.includeLocations, b.includeLocations) || !sortedEqual(a.excludeLocations, b.excludeLocations)) dims.push('locations');
  if (!sortedEqual(a.signInRisk, b.signInRisk) || !sortedEqual(a.userRisk, b.userRisk)) dims.push('risk levels');
  return dims.join(', ');
}

function analyse(policies) {
  const enabled = policies.filter((p) => p.state === 'enabled');
  const reportOnly = policies.filter((p) => p.state === 'enabledForReportingButNotEnforced');
  const disabled = policies.filter((p) => p.state === 'disabled' || p.state === 'unknown');

  const gaps = [];
  const caveats = [];

  // --- MFA for all users / all apps ---
  const hardMfaAll = enabled.filter((p) => includesAllUsers(p) && includesAllApps(p) && requiresMfaHard(p) && !isBlock(p));
  const softMfaAll = enabled.filter((p) => includesAllUsers(p) && includesAllApps(p) && requiresMfaSoft(p) && !isBlock(p));
  if (hardMfaAll.length === 0 && softMfaAll.length === 0) {
    gaps.push('No enabled policy requires MFA for all users across all cloud apps.');
  } else {
    for (const p of hardMfaAll) {
      const notes = [exclusionNote(p), ...scopeNarrowingNotes(p)].filter(Boolean);
      if (notes.length) caveats.push(`"${p.name}" looks like it requires MFA for all users/apps, but ${notes.join('; ')}.`);
    }
    for (const p of softMfaAll) {
      const notes = [exclusionNote(p), ...scopeNarrowingNotes(p)].filter(Boolean);
      caveats.push(
        `"${p.name}" offers mfa as one of several alternative controls (${controlSummary(p)}) rather than requiring it outright \u2014 someone could satisfy this policy a different way and never be prompted for MFA${notes.length ? '. Also: ' + notes.join('; ') : ''}.`,
      );
    }
    if (hardMfaAll.length === 0) {
      gaps.push('MFA appears only as an optional (OR-combined) control on policies covering all users/apps \u2014 nothing requires it outright. See the caveats below.');
    }
  }

  // --- Legacy authentication ---
  const fullyBlocked = enabled.filter((p) => legacyAuthTypesBlocked(p).length === LEGACY_AUTH_TYPES.length);
  const partiallyBlocked = enabled.filter((p) => {
    const n = legacyAuthTypesBlocked(p).length;
    return n > 0 && n < LEGACY_AUTH_TYPES.length;
  });
  if (fullyBlocked.length === 0 && partiallyBlocked.length === 0) {
    gaps.push('No enabled policy blocks legacy authentication (Exchange ActiveSync / other clients).');
  } else if (fullyBlocked.length === 0) {
    for (const p of partiallyBlocked) {
      const blocked = legacyAuthTypesBlocked(p);
      const missing = LEGACY_AUTH_TYPES.filter((t) => !blocked.includes(t));
      gaps.push(`"${p.name}" blocks legacy auth for ${blocked.join(', ')} but not ${missing.join(', ')} \u2014 legacy-auth blocking is incomplete.`);
    }
  } else {
    for (const p of fullyBlocked) {
      const notes = [userAppScopeNote(p), exclusionNote(p), ...scopeNarrowingNotes(p).filter((n) => !n.startsWith('client app types'))].filter(Boolean);
      if (notes.length) caveats.push(`"${p.name}" fully blocks legacy auth (both types), but ${notes.join('; ')}.`);
    }
  }

  // --- Privileged roles ---
  const roleTargeted = enabled.filter(targetsRoles);
  if (roleTargeted.length === 0) {
    gaps.push('No enabled policy explicitly targets privileged directory roles.');
  } else {
    const protectedRoles = roleTargeted.filter((p) => requiresMfaHard(p) || requiresDeviceHard(p));
    if (protectedRoles.length === 0) {
      gaps.push('Role-targeted polic' + (roleTargeted.length === 1 ? 'y exists' : 'ies exist') + ', but none require MFA or a compliant/domain-joined device outright.');
    } else {
      for (const p of protectedRoles) {
        const softOnly = !requiresMfaHard(p) && !requiresDeviceHard(p) && (requiresMfaSoft(p) || isSoftControl(p, 'compliantDevice') || isSoftControl(p, 'domainJoinedDevice'));
        if (softOnly) caveats.push(`"${p.name}" targets privileged roles, but MFA/device is only an OR-combined option, not guaranteed.`);
      }
    }
  }

  // --- Device / app assurance anywhere ---
  if (!enabled.some((p) => requiresDeviceHard(p) || requiresAppAssuranceHard(p))) {
    gaps.push('No enabled policy requires a compliant/domain-joined device or an approved/compliant app anywhere \u2014 worth confirming device assurance is handled, even if not here.');
  }

  // --- Risk-based policies ---
  if (!enabled.some((p) => p.signInRisk.length || p.userRisk.length)) {
    gaps.push('No sign-in-risk or user-risk based policy found (requires Entra ID P2 \u2014 ignore this if you\u2019re on P1).');
  }

  // --- Lockout risk ---
  const lockoutRisks = enabled
    .filter((p) => isBlock(p) && includesAllUsers(p) && includesAllApps(p))
    .map((p) => ({ name: p.name, excludeUsers: p.excludeUsers, excludeGroups: p.excludeGroups, narrowing: scopeNarrowingNotes(p) }));

  const noOps = enabled.filter((p) => allControlTokens(p).length === 0 && !p.hasSessionControls).map((p) => p.name);

  // --- Overlaps (capped for very large sets) ---
  const overlaps = [];
  let overlapSkipped = false;
  if (enabled.length > MAX_POLICIES_FOR_OVERLAP) {
    overlapSkipped = true;
  } else {
    for (let i = 0; i < enabled.length; i++) {
      for (let j = i + 1; j < enabled.length; j++) {
        const a = enabled[i];
        const b = enabled[j];
        if (!usersOverlap(a, b) || !appsOverlap(a, b)) continue;
        let kind;
        let note;
        if (isBlock(a) !== isBlock(b)) {
          kind = 'conflict';
          note = 'One blocks, the other grants, over overlapping scope \u2014 block generally wins, but confirm that\u2019s intended.';
        } else if (sameControls(a, b)) {
          if (conditionsRoughlyMatch(a, b)) {
            kind = isBlock(a) ? 'redundant-block' : 'redundant';
            note = isBlock(a)
              ? 'Both policies block this overlapping scope with matching conditions \u2014 likely redundant.'
              : 'Same grant controls and matching conditions over overlapping scope \u2014 consider consolidating into one policy.';
          } else {
            kind = 'overlap-differs';
            note = `Same grant controls over overlapping scope, but they differ in ${conditionDifferenceNote(a, b)} \u2014 treat as independent until you\u2019ve compared those conditions directly, not as redundant.`;
          }
        } else {
          kind = 'layered';
          note = 'Different controls over overlapping scope \u2014 Entra applies both (AND) when a sign-in matches each, so this person would need to satisfy all of them together. Confirm that\u2019s intentional layering, not accidental over-restriction.';
        }
        overlaps.push({ a: a.name, b: b.name, aControls: controlSummary(a), bControls: controlSummary(b), kind, note });
      }
    }
  }

  // --- Exclusions ---
  const exclusionEntries = [];
  const exclusionCounts = new Map();
  for (const p of [...enabled, ...reportOnly]) {
    const all = [...p.excludeUsers, ...p.excludeGroups, ...p.excludeRoles, ...p.excludeGuests];
    if (all.length === 0) continue;
    exclusionEntries.push({ name: p.name, state: p.state, excludeUsers: p.excludeUsers, excludeGroups: p.excludeGroups, excludeRoles: p.excludeRoles, excludeGuests: p.excludeGuests });
    for (const id of all) exclusionCounts.set(id, (exclusionCounts.get(id) || 0) + 1);
  }
  const repeatedExclusions = [...exclusionCounts.entries()].filter(([, n]) => n > 1).sort((x, y) => y[1] - x[1]);

  const dataWarnings = policies
    .filter((p) => allControlTokens(p).length === 0 && !p.hasSessionControls && p.state !== 'enabled')
    .map((p) => `"${p.name}" (${p.state}) has no grantControls or sessionControls in the pasted JSON \u2014 either it genuinely does nothing, or the export was sanitised more heavily than expected.`);

  // --- Authentication strength this tool doesn't recognise ---
  const unknownStrengthPolicies = enabled.filter(hasUnrecognizedAuthStrength);
  for (const p of unknownStrengthPolicies) {
    caveats.push(
      `"${p.name}" uses an authentication strength this tool doesn\u2019t recognise (id ${p.authStrengthId}) \u2014 a custom strength\u2019s real definition lives in a separate Graph resource (authenticationStrengthPolicies) that isn\u2019t in this export, so it could require anything from a single factor to phishing-resistant MFA. Excluded from the MFA/device checks above until you confirm by hand what it actually requires.`,
    );
  }

  return {
    counts: { total: policies.length, enabled: enabled.length, reportOnly: reportOnly.length, disabled: disabled.length },
    gaps,
    caveats,
    lockoutRisks,
    noOps,
    overlaps,
    overlapSkipped,
    overlapSkippedAt: MAX_POLICIES_FOR_OVERLAP,
    exclusionEntries,
    repeatedExclusions,
    dataWarnings,
    disabledNames: disabled.map((p) => p.name),
    reportOnlyNames: reportOnly.map((p) => p.name),
  };
}

function selfTest() {
  const failures = [];
  const check = (condition, message) => {
    if (!condition) failures.push(message);
  };

  const basePolicy = (overrides) =>
    Object.assign(
      {
        id: 'p1',
        displayName: 'Test policy',
        state: 'enabled',
        conditions: { users: { includeUsers: ['All'] }, applications: { includeApplications: ['All'] } },
        grantControls: { operator: 'OR', builtInControls: ['mfa'] },
      },
      overrides,
    );

  // --- Hard vs soft MFA ---
  {
    const { policies } = parseInput(JSON.stringify([basePolicy({})]));
    const r = analyse(policies);
    check(!r.gaps.some((g) => /MFA for all users/.test(g)), 'single-control MFA policy should satisfy the all-users-MFA baseline');
  }
  {
    const p = basePolicy({ grantControls: { operator: 'OR', builtInControls: ['mfa', 'compliantDevice'] } });
    const { policies } = parseInput(JSON.stringify([p]));
    const r = analyse(policies);
    check(
      r.gaps.some((g) => /optional/i.test(g)) || r.caveats.some((c) => /alternative/i.test(c)),
      'OR-combined mfa+compliantDevice must not be treated as a hard MFA guarantee',
    );
  }
  {
    const p = basePolicy({ grantControls: { operator: 'AND', builtInControls: ['mfa', 'compliantDevice'] } });
    const { policies } = parseInput(JSON.stringify([p]));
    const r = analyse(policies);
    check(!r.gaps.some((g) => /MFA for all users/.test(g)), 'AND-combined mfa+compliantDevice is a hard MFA guarantee and should satisfy the baseline');
  }

  // --- Authentication strength: recognised, alone (hard MFA-equivalent) ---
  // Shaped exactly as the CA Builder tool (/ca-builder) emits it: no builtInControls,
  // authenticationStrength@odata.bind pointing at a built-in strength id. This is the
  // realistic "built a policy with the Builder, pasted its JSON into the Reviewer" case.
  {
    const p = basePolicy({
      grantControls: { operator: 'OR', 'authenticationStrength@odata.bind': 'https://graph.microsoft.com/v1.0/policies/authenticationStrengthPolicies/00000000-0000-0000-0000-000000000002' },
    });
    const { policies } = parseInput(JSON.stringify([p]));
    const r = analyse(policies);
    check(!r.gaps.some((g) => /MFA for all users/.test(g)), 'a recognised built-in authentication strength (Builder @odata.bind shape) must satisfy the all-users-MFA baseline');
    check(!r.noOps.includes(p.displayName), 'a policy whose only grant control is a recognised authentication strength must not be reported as a no-op');
  }

  // --- Authentication strength: recognised, combined with another control under OR (soft) ---
  // Also Builder-shaped: phishing-resistant MFA as an alternative to compliantDevice.
  {
    const p = basePolicy({
      grantControls: {
        operator: 'OR',
        builtInControls: ['compliantDevice'],
        'authenticationStrength@odata.bind': 'https://graph.microsoft.com/v1.0/policies/authenticationStrengthPolicies/00000000-0000-0000-0000-000000000004',
      },
    });
    const { policies } = parseInput(JSON.stringify([p]));
    const r = analyse(policies);
    check(
      r.caveats.some((c) => /alternative/i.test(c)) || r.gaps.some((g) => /optional/i.test(g)),
      'a recognised authentication strength OR-combined with another control must not be treated as a hard MFA guarantee',
    );
  }

  // --- Authentication strength: recognised, expanded read-shape (live Graph GET) ---
  {
    const p = basePolicy({ grantControls: { operator: 'OR', authenticationStrength: { id: '00000000-0000-0000-0000-000000000003', displayName: 'Passwordless MFA' } } });
    const { policies } = parseInput(JSON.stringify([p]));
    const r = analyse(policies);
    check(!r.gaps.some((g) => /MFA for all users/.test(g)), 'a recognised authentication strength in the expanded read-shape must also satisfy the all-users-MFA baseline');
  }

  // --- Authentication strength: unrecognised/custom id must be reported as unknown, not miscounted ---
  {
    const p = basePolicy({ grantControls: { operator: 'OR', authenticationStrength: { id: 'custom-strength-guid', displayName: 'Finance custom strength' } } });
    const { policies } = parseInput(JSON.stringify([p]));
    const r = analyse(policies);
    check(r.caveats.some((c) => /doesn.t recognise/.test(c) && /custom-strength-guid/.test(c)), 'an unrecognised authentication strength must be explicitly reported as unknown');
    check(!r.noOps.includes(p.displayName), 'a policy using an unrecognised authentication strength must not be reported as a no-op either - it has a grant control, just an unknown one');
    check(r.gaps.some((g) => /MFA for all users/.test(g)), 'an unrecognised strength must not be silently counted toward the MFA baseline - the gap should still show, explained by the caveat above');
  }

  // --- Redundancy must not be claimed across two different authentication strengths ---
  {
    const a = basePolicy({ id: 'a', displayName: 'A', grantControls: { operator: 'OR', authenticationStrength: { id: '00000000-0000-0000-0000-000000000002' } } });
    const b = basePolicy({ id: 'b', displayName: 'B', grantControls: { operator: 'OR', authenticationStrength: { id: '00000000-0000-0000-0000-000000000004' } } });
    const { policies } = parseInput(JSON.stringify([a, b]));
    const r = analyse(policies);
    check(!r.overlaps.some((o) => o.kind === 'redundant' || o.kind === 'redundant-block'), 'two policies requiring different authentication strengths must not be called redundant just because builtInControls is empty on both');
  }

  // --- issue #89, case 1: legacy-auth full block with an excluded app gets no caveat ---
  {
    const p = basePolicy({
      conditions: {
        users: { includeUsers: ['All'] },
        applications: { includeApplications: ['All'], excludeApplications: ['fictional-app'] },
        clientAppTypes: ['exchangeActiveSync', 'other'],
      },
      grantControls: { operator: 'OR', builtInControls: ['block'] },
    });
    const { policies } = parseInput(JSON.stringify([p]));
    const r = analyse(policies);
    check(
      r.caveats.some((c) => /fully blocks legacy auth/.test(c) && /excludes 1 app/.test(c) && /fictional-app/.test(c)),
      'a legacy-auth full block that excludes a specific app must surface that exclusion as a caveat (issue #89, case 1)',
    );
  }

  // --- issue #89, case 2: MFA-all with an excluded location gets no caveat ---
  {
    const p = basePolicy({
      conditions: {
        users: { includeUsers: ['All'] },
        applications: { includeApplications: ['All'] },
        locations: { includeLocations: ['All'], excludeLocations: ['fictional-location'] },
      },
      grantControls: { operator: 'OR', builtInControls: ['mfa'] },
    });
    const { policies } = parseInput(JSON.stringify([p]));
    const r = analyse(policies);
    check(
      r.caveats.some((c) => /excludes location\(s\) fictional-location/.test(c)),
      'a hard MFA-all policy that excludes a specific location must surface that exclusion as a caveat (issue #89, case 2)',
    );
  }
  // ...and the same for an excluded platform, on its own policy.
  {
    const p = basePolicy({
      conditions: {
        users: { includeUsers: ['All'] },
        applications: { includeApplications: ['All'] },
        platforms: { includePlatforms: ['all'], excludePlatforms: ['fictional-platform'] },
      },
      grantControls: { operator: 'OR', builtInControls: ['mfa'] },
    });
    const { policies } = parseInput(JSON.stringify([p]));
    const r = analyse(policies);
    check(
      r.caveats.some((c) => /excludes platform\(s\) fictional-platform/.test(c)),
      'a hard MFA-all policy that excludes a specific platform must surface that exclusion as a caveat (issue #89, case 2)',
    );
  }

  // --- issue #89, case 3: clientAppTypes: ['all'] must count as blocking legacy auth ---
  {
    const p = basePolicy({
      conditions: { users: { includeUsers: ['All'] }, applications: { includeApplications: ['All'] }, clientAppTypes: ['all'] },
      grantControls: { operator: 'OR', builtInControls: ['block'] },
    });
    const { policies } = parseInput(JSON.stringify([p]));
    const r = analyse(policies);
    check(
      !r.gaps.some((g) => /legacy auth/.test(g)),
      'clientAppTypes: ["all"] necessarily includes both legacy auth types and must satisfy the legacy-auth-blocked baseline (issue #89, case 3)',
    );
  }

  // --- issue #89, case 4: a prototype property name must never be read as a known strength id ---
  {
    for (const trickyId of ['toString', 'constructor', 'hasOwnProperty', '__proto__']) {
      const p = basePolicy({ grantControls: { operator: 'OR', authenticationStrength: { id: trickyId } } });
      const { policies } = parseInput(JSON.stringify([p]));
      const r = analyse(policies);
      check(
        r.gaps.some((g) => /MFA for all users/.test(g)) && r.caveats.some((c) => /doesn.t recognise/.test(c) && new RegExp(trickyId.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')).test(c)),
        `an authentication strength id of "${trickyId}" must be treated as unknown, never as MFA assurance via prototype-chain lookup (issue #89, case 4)`,
      );
    }
  }

  // --- Unsupported scope condition: an application filter alongside "all apps" ---
  {
    const p = basePolicy({
      conditions: {
        users: { includeUsers: ['All'] },
        applications: { includeApplications: ['All'], applicationFilter: { mode: 'include', rule: 'tags.contains("finance")' } },
      },
      grantControls: { operator: 'OR', builtInControls: ['mfa'] },
    });
    const { policies } = parseInput(JSON.stringify([p]));
    const r = analyse(policies);
    check(
      r.caveats.some((c) => /conditions\.applications\.applicationFilter/.test(c)),
      'an applicationFilter alongside includeApplications: ["All"] must be flagged as a caveat, not silently treated as unrestricted coverage',
    );
  }

  // --- Unsupported scope condition: workload-identity targeting via clientApplications ---
  {
    const p = basePolicy({
      conditions: { users: { includeUsers: ['All'] }, clientApplications: { includeServicePrincipals: ['All'] }, applications: { includeApplications: ['All'] } },
      grantControls: { operator: 'OR', builtInControls: ['mfa'] },
    });
    const { policies } = parseInput(JSON.stringify([p]));
    const r = analyse(policies);
    check(
      r.caveats.some((c) => /conditions\.clientApplications/.test(c)),
      'a policy scoping by conditions.clientApplications (workload identity / service principal targeting) must be flagged, since this tool never reads that into includeUsers',
    );
  }

  // --- Redundancy must not be claimed when either policy has an unsupported condition ---
  {
    const a = basePolicy({ id: 'a', displayName: 'A', conditions: { users: { includeUsers: ['All'] }, applications: { includeApplications: ['All'], applicationFilter: { mode: 'include', rule: 'x' } } } });
    const b = basePolicy({ id: 'b', displayName: 'B', conditions: { users: { includeUsers: ['All'] }, applications: { includeApplications: ['All'] } } });
    const { policies } = parseInput(JSON.stringify([a, b]));
    const r = analyse(policies);
    check(
      !r.overlaps.some((o) => o.kind === 'redundant' || o.kind === 'redundant-block'),
      'an applicationFilter on either side of an overlap must rule out a redundant classification',
    );
  }

  // --- Exclusions caveat ---
  {
    const p = basePolicy({ conditions: { users: { includeUsers: ['All'], excludeUsers: ['u1', 'u2'] }, applications: { includeApplications: ['All'] } }, grantControls: { operator: 'OR', builtInControls: ['mfa'] } });
    const { policies } = parseInput(JSON.stringify([p]));
    const r = analyse(policies);
    check(r.caveats.some((c) => /excludes 2 id/.test(c)), 'exclusions on an otherwise-satisfying policy must surface as a caveat, not a silent pass');
  }

  // --- Narrow scope caveat ---
  {
    const p = basePolicy({ conditions: { users: { includeUsers: ['All'] }, applications: { includeApplications: ['All'] }, clientAppTypes: ['browser'] } });
    const { policies } = parseInput(JSON.stringify([p]));
    const r = analyse(policies);
    check(r.caveats.some((c) => /client app types/.test(c)), 'narrow clientAppTypes must be surfaced as a caveat on an all-users-MFA claim');
  }

  // --- App exclusion caveat (MFA-all otherwise satisfied) ---
  {
    const p = basePolicy({
      conditions: { users: { includeUsers: ['All'] }, applications: { includeApplications: ['All'], excludeApplications: ['finance-app-id'] } },
      grantControls: { operator: 'OR', builtInControls: ['mfa'] },
    });
    const { policies } = parseInput(JSON.stringify([p]));
    const r = analyse(policies);
    check(
      r.caveats.some((c) => /excludes 1 app/.test(c) && /finance-app-id/.test(c)),
      'a hard MFA-all-users/apps policy that excludes a specific app must surface that exclusion as a caveat, not pass silently',
    );
  }

  // --- Narrow user/app scope caveat (legacy-auth fully blocked, but only for one user/app) ---
  {
    const p = basePolicy({
      conditions: {
        users: { includeUsers: ['single-user-id'] },
        applications: { includeApplications: ['single-app-id'] },
        clientAppTypes: ['exchangeActiveSync', 'other'],
      },
      grantControls: { operator: 'OR', builtInControls: ['block'] },
    });
    const { policies } = parseInput(JSON.stringify([p]));
    const r = analyse(policies);
    check(
      r.caveats.some((c) => /fully blocks legacy auth/.test(c) && /1 named user/.test(c) && /1 named app/.test(c) && /not "All"/.test(c)),
      'a policy that fully blocks legacy auth but only targets one user and one app must warn that coverage isn\u2019t tenant-wide',
    );
    check(!r.gaps.some((g) => /legacy auth/.test(g)), 'a narrowly-scoped full legacy-auth block is still a caveat, not a confirmed gap - the policy genuinely does block both types');
  }

  // --- Legacy auth full vs partial ---
  {
    const p = basePolicy({ conditions: { users: { includeUsers: ['All'] }, applications: { includeApplications: ['All'] }, clientAppTypes: ['exchangeActiveSync'] }, grantControls: { operator: 'OR', builtInControls: ['block'] } });
    const { policies } = parseInput(JSON.stringify([p]));
    const r = analyse(policies);
    check(r.gaps.some((g) => /incomplete/.test(g)), 'blocking only exchangeActiveSync (not other) must be reported as incomplete legacy-auth coverage');
  }
  {
    const p = basePolicy({ conditions: { users: { includeUsers: ['All'] }, applications: { includeApplications: ['All'] }, clientAppTypes: ['exchangeActiveSync', 'other'] }, grantControls: { operator: 'OR', builtInControls: ['block'] } });
    const { policies } = parseInput(JSON.stringify([p]));
    const r = analyse(policies);
    check(!r.gaps.some((g) => /legacy auth/.test(g)), 'blocking both exchangeActiveSync and other should fully satisfy the legacy-auth baseline');
  }

  // --- @odata.nextLink detection ---
  {
    const { topWarnings } = parseInput(JSON.stringify({ value: [basePolicy({})], '@odata.nextLink': 'https://graph.microsoft.com/v1.0/...' }));
    check(topWarnings.some((w) => /nextLink/.test(w)), '@odata.nextLink must produce a pagination warning');
  }
  {
    const { topWarnings } = parseInput(JSON.stringify({ value: [basePolicy({})] }));
    check(!topWarnings.some((w) => /nextLink/.test(w)), 'no nextLink warning should appear when there is no nextLink');
  }

  // --- Malformed envelope detection ---
  {
    let threw = false;
    try {
      parseInput(JSON.stringify({ '@odata.context': 'https://graph.microsoft.com/v1.0/$metadata#foo' }));
    } catch (e) {
      threw = /envelope/.test(e.message);
    }
    check(threw, 'an @odata envelope with no value array must be rejected with a clear error, not treated as one policy');
  }

  // --- Item that doesn't look like a policy ---
  {
    const { policies, topWarnings } = parseInput(JSON.stringify([basePolicy({}), { foo: 'bar' }]));
    check(policies.some((p) => p.looksIncomplete), 'an object with no CA-policy-shaped fields should be flagged as looksIncomplete');
    check(topWarnings.some((w) => /don.t have any field/.test(w)), 'at least one top-level warning should mention the unrecognised item');
  }

  // --- Redundancy requires matching conditions ---
  {
    const a = basePolicy({ id: 'a', displayName: 'A', conditions: { users: { includeUsers: ['All'] }, applications: { includeApplications: ['All'] }, clientAppTypes: ['browser'] } });
    const b = basePolicy({ id: 'b', displayName: 'B', conditions: { users: { includeUsers: ['All'] }, applications: { includeApplications: ['All'] }, clientAppTypes: ['mobileAppsAndDesktopClients'] } });
    const { policies } = parseInput(JSON.stringify([a, b]));
    const r = analyse(policies);
    check(
      r.overlaps.some((o) => o.kind === 'overlap-differs') && !r.overlaps.some((o) => o.kind === 'redundant'),
      'two policies with matching grant controls but different clientAppTypes must not be called redundant',
    );
  }
  {
    const a = basePolicy({ id: 'a', displayName: 'A' });
    const b = basePolicy({ id: 'b', displayName: 'B' });
    const { policies } = parseInput(JSON.stringify([a, b]));
    const r = analyse(policies);
    check(r.overlaps.some((o) => o.kind === 'redundant'), 'two policies with fully matching conditions and controls should be called redundant');
  }

  // --- Input-size limits ---
  {
    let threw = false;
    try {
      parseInput('x'.repeat(MAX_INPUT_CHARS + 1));
    } catch (e) {
      threw = /MB limit/.test(e.message);
    }
    check(threw, 'input over the character limit must be rejected before attempting to parse it');
  }
  {
    const many = Array.from({ length: MAX_POLICIES + 1 }, (_, i) => basePolicy({ id: 'p' + i }));
    let threw = false;
    try {
      parseInput(JSON.stringify(many));
    } catch (e) {
      threw = /policy limit/.test(e.message);
    }
    check(threw, 'a policy count over the limit must be rejected');
  }
  {
    const many = Array.from({ length: MAX_POLICIES_FOR_OVERLAP + 1 }, (_, i) => basePolicy({ id: 'p' + i, displayName: 'p' + i }));
    const { policies } = parseInput(JSON.stringify(many));
    const r = analyse(policies);
    check(r.overlapSkipped === true && r.overlaps.length === 0, 'overlap analysis must be skipped (not silently truncated) above the overlap threshold');
  }

  // --- Basic malformed-JSON and empty-input handling still work ---
  {
    let threw = false;
    try {
      parseInput('not json');
    } catch (e) {
      threw = /isn.t valid JSON/.test(e.message);
    }
    check(threw, 'invalid JSON must raise a clear error');
  }

  if (failures.length) {
    throw new Error('CA policy reviewer self-test failed:\n' + failures.map((f) => '  - ' + f).join('\n'));
  }
  return true;
}

if (typeof process !== 'undefined' && process.argv && process.argv.includes('--self-test')) {
  selfTest();
  console.log('CA policy reviewer self-test passed (MFA strength, authentication strength (recognised + unknown, both JSON shapes), unsupported scope conditions, identity/app/location/platform exclusions, scope narrowing, narrow-scope legacy-auth coverage, legacy auth completeness, pagination, malformed exports, redundancy, input limits).');
}
