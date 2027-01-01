// Conditional Access Policy Set Reviewer - browser-only DOM wiring.
//
// Split out from ca-policy-review-core.mjs so the analysis logic (tested via
// --self-test in Node) stays free of document/window references. This file is the
// other half: it reads the textarea, calls into the core functions, and renders the
// result. Like the core file, it has no import/export statements and is spliced
// byte-for-byte into the page's inline <script> at build time - see
// src/pages/ca-policy-reviewer.astro.

function el(tag, attrs, children) {
  const node = document.createElement(tag);
  if (attrs) {
    for (const [k, v] of Object.entries(attrs)) {
      if (k === 'class') node.className = v;
      else node.setAttribute(k, v);
    }
  }
  for (const child of children || []) {
    node.appendChild(typeof child === 'string' ? document.createTextNode(child) : child);
  }
  return node;
}

function section(titleText, bodyNodes) {
  return el('section', { class: 'report-section' }, [el('h2', null, [titleText]), ...bodyNodes]);
}

function listOf(items) {
  return el('ul', null, items.map((t) => el('li', null, [t])));
}

function render(result, topWarnings) {
  const out = document.getElementById('output');
  out.replaceChildren();

  if (topWarnings && topWarnings.length) {
    out.appendChild(el('div', { class: 'notice' }, [listOf(topWarnings)]));
  }

  const c = result.counts;
  out.appendChild(
    el('div', { class: 'summary' }, [
      el('span', null, [`${c.total} polic${c.total === 1 ? 'y' : 'ies'}`]),
      el('span', null, [`${c.enabled} enabled`]),
      el('span', null, [`${c.reportOnly} report-only`]),
      el('span', null, [`${c.disabled} disabled`]),
    ]),
  );

  out.appendChild(
    section('Coverage gaps', [
      el('p', null, ['Confirmed: nothing in the pasted data could satisfy this check.']),
      result.gaps.length
        ? listOf(result.gaps)
        : el('p', { class: 'ok' }, ['No confirmed gaps against the baseline checks this tool runs \u2014 see "Worth checking" below, and the disclaimers above on what this tool can\u2019t see.']),
    ]),
  );

  if (result.caveats.length) {
    out.appendChild(
      section('Worth checking', [
        el('p', null, ['Something in the data might satisfy a baseline, but a condition this tool can\u2019t fully evaluate means it\u2019s not a confirmed pass either:']),
        listOf(result.caveats),
      ]),
    );
  }

  if (result.lockoutRisks.length) {
    out.appendChild(
      section('Lockout risk', [
        el('p', null, ['A block policy matches all users and all apps \u2014 confirm break-glass / emergency-access accounts are excluded:']),
        listOf(
          result.lockoutRisks.map((r) => {
            const excl = [...r.excludeUsers, ...r.excludeGroups];
            const extra = r.narrowing && r.narrowing.length ? ` (also: ${r.narrowing.join('; ')})` : '';
            return `"${r.name}" \u2014 current exclusions: ${excl.length ? excl.join(', ') : 'none listed'}${extra}`;
          }),
        ),
      ]),
    );
  }

  if (result.noOps.length) {
    out.appendChild(
      section('No-op policies', [
        el('p', null, ['Enabled, but with no grant controls and no session controls in the pasted JSON \u2014 check these are intentional:']),
        listOf(result.noOps),
      ]),
    );
  }

  out.appendChild(
    section('Overlaps', [
      result.overlapSkipped
        ? el('p', { class: 'ok' }, [
            `${result.counts.enabled} enabled policies is over this tool's ${result.overlapSkippedAt}-policy limit for pairwise comparison \u2014 overlap analysis was skipped rather than silently truncated. Other checks above still ran on the full set.`,
          ])
        : result.overlaps.length
          ? listOf(result.overlaps.map((o) => `[${o.kind}] "${o.a}" (${o.aControls}) \u2194 "${o.b}" (${o.bControls}) \u2014 ${o.note}`))
          : el('p', { class: 'ok' }, ['No overlapping enabled policies found by this tool\u2019s scope comparison.']),
    ]),
  );

  out.appendChild(
    section('Exclusions', [
      result.repeatedExclusions.length
        ? el('div', null, [
            el('p', null, ['IDs excluded from more than one policy \u2014 confirm each is an intentional, known exception:']),
            listOf(result.repeatedExclusions.map(([id, n]) => `${id} \u2014 excluded in ${n} policies`)),
          ])
        : el('p', { class: 'ok' }, ['No ID is excluded from more than one policy.']),
      result.exclusionEntries.length
        ? el('details', null, [
            el('summary', null, ['Per-policy exclusions']),
            listOf(
              result.exclusionEntries.map((e) => {
                const parts = [];
                if (e.excludeUsers.length) parts.push('users: ' + e.excludeUsers.join(', '));
                if (e.excludeGroups.length) parts.push('groups: ' + e.excludeGroups.join(', '));
                if (e.excludeRoles.length) parts.push('roles: ' + e.excludeRoles.join(', '));
                if (e.excludeGuests.length) parts.push('guests: ' + e.excludeGuests.join(', '));
                return `"${e.name}" (${e.state}) \u2014 ${parts.join('; ')}`;
              }),
            ),
          ])
        : null,
    ].filter(Boolean)),
  );

  if (result.reportOnlyNames.length || result.disabledNames.length) {
    out.appendChild(
      section('Not currently enforcing', [
        result.reportOnlyNames.length ? el('p', null, ['Report-only: ' + result.reportOnlyNames.join(', ')]) : null,
        result.disabledNames.length ? el('p', null, ['Disabled: ' + result.disabledNames.join(', ')]) : null,
      ].filter(Boolean)),
    );
  }

  if (result.dataWarnings.length) {
    out.appendChild(section('Data warnings', [listOf(result.dataWarnings)]));
  }

  out.hidden = false;
}

function showError(message) {
  const box = document.getElementById('errorBox');
  box.textContent = message;
  box.hidden = false;
  document.getElementById('output').hidden = true;
}

function runReview() {
  const box = document.getElementById('errorBox');
  box.hidden = true;
  const text = document.getElementById('policyInput').value.trim();
  if (!text) {
    showError('Paste a policy export first.');
    return;
  }
  try {
    const { policies, topWarnings } = parseInput(text);
    render(analyse(policies), topWarnings);
  } catch (e) {
    showError(e.message);
  }
}

const examplePolicies = {
  value: [
    {
      id: 'policy-mfa-all',
      displayName: 'Require MFA for all users',
      state: 'enabled',
      conditions: {
        users: { includeUsers: ['All'], excludeUsers: ['breakglass-1'] },
        applications: { includeApplications: ['All'] },
        clientAppTypes: ['all'],
      },
      grantControls: { operator: 'OR', builtInControls: ['mfa'] },
    },
    {
      id: 'policy-block-legacy',
      displayName: 'Block legacy authentication',
      state: 'enabled',
      conditions: {
        users: { includeUsers: ['All'], excludeUsers: ['breakglass-1'] },
        applications: { includeApplications: ['All'] },
        clientAppTypes: ['exchangeActiveSync', 'other'],
      },
      grantControls: { operator: 'OR', builtInControls: ['block'] },
    },
    {
      id: 'policy-admins-device',
      displayName: 'Admins require compliant device',
      state: 'enabled',
      conditions: {
        users: { includeRoles: ['global-admin-role-id', 'sec-admin-role-id'], excludeUsers: ['breakglass-1'] },
        applications: { includeApplications: ['All'] },
      },
      grantControls: { operator: 'AND', builtInControls: ['mfa', 'compliantDevice'] },
    },
    {
      id: 'policy-sharepoint-mfa',
      displayName: 'MFA for SharePoint (overlaps with the all-users policy)',
      state: 'enabled',
      conditions: {
        users: { includeUsers: ['All'], excludeUsers: ['service-account-1'] },
        applications: { includeApplications: ['sharepoint-app-id'] },
      },
      grantControls: { operator: 'OR', builtInControls: ['mfa'] },
    },
    {
      id: 'policy-finance-app-protection',
      displayName: 'Finance app requires approved app (conflicts if device also required)',
      state: 'enabledForReportingButNotEnforced',
      conditions: {
        users: { includeGroups: ['finance-group-id'], excludeUsers: ['breakglass-1'] },
        applications: { includeApplications: ['finance-app-id'] },
      },
      grantControls: { operator: 'OR', builtInControls: ['approvedApplication'] },
    },
    {
      id: 'policy-old-draft',
      displayName: 'Old draft, never finished',
      state: 'disabled',
      conditions: { users: { includeUsers: ['All'] }, applications: { includeApplications: ['All'] } },
      grantControls: {},
    },
    {
      id: 'policy-browser-mfa-optional',
      displayName: 'Browser sign-in: MFA or compliant device (OR)',
      state: 'enabled',
      conditions: {
        users: { includeUsers: ['All'], excludeUsers: ['breakglass-1'] },
        applications: { includeApplications: ['All'] },
        clientAppTypes: ['browser'],
      },
      grantControls: { operator: 'OR', builtInControls: ['mfa', 'compliantDevice'] },
    },
  ],
};

document.getElementById('reviewBtn').addEventListener('click', runReview);
document.getElementById('exampleBtn').addEventListener('click', () => {
  document.getElementById('policyInput').value = JSON.stringify(examplePolicies, null, 2);
  runReview();
});
document.getElementById('clearBtn').addEventListener('click', () => {
  document.getElementById('policyInput').value = '';
  document.getElementById('errorBox').hidden = true;
  document.getElementById('output').hidden = true;
  document.getElementById('output').replaceChildren();
});
