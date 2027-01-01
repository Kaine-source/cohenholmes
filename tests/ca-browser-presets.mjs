// After npm run build, exercise the unmodified page with installed Chrome.
// All browser requests are intercepted. No server or tenant is involved.
import assert from 'node:assert/strict';
import { chromium } from 'playwright-core';

const cases = {
  'unmanaged-contain': {
    displayName: 'Browser sessions on all devices — MFA, 4-hour sign-in frequency and no persistence',
    sessionControls: {
      signInFrequency: {
        value: 4, type: 'hours', frequencyInterval: 'timeBased',
        authenticationType: 'primaryAndSecondaryAuthentication', isEnabled: true,
      },
      persistentBrowser: { mode: 'never', isEnabled: true },
    },
    limitation: /Other device requirements still apply/,
  },
  'unmanaged-mdca': {
    displayName: 'Browser sessions on all devices — MFA and download blocking',
    sessionControls: { cloudAppSecurity: { cloudAppSecurityType: 'blockDownloads', isEnabled: true } },
    limitation: /supported apps configured for Conditional Access App Control/,
  },
};

const browser = await chromium.launch(process.env.CHROME_BIN
  ? { executablePath: process.env.CHROME_BIN }
  : { channel: 'chrome' });
try {
  const page = await browser.newPage({ serviceWorkers: 'block' });
  page.setDefaultTimeout(5000);
  const origin = 'https://builder.invalid';
  await page.route('**/*', route => {
    const url = new URL(route.request().url());
    if (url.origin !== origin) return route.abort();
    if (url.pathname === '/ca-builder/') return route.fulfill({ path: 'dist/ca-builder/index.html' });
    if (url.pathname.startsWith('/_astro/')) return route.fulfill({ path: 'dist' + url.pathname });
    return route.abort();
  });
  await page.goto(origin + '/ca-builder/');
  const picker = page.locator('#preset');
  for (const key of ['unmanaged-contain', 'unmanaged-mdca', 'baseline']) {
    // A preset must restore safe defaults even after editing a previous policy.
    await page.selectOption('#state', 'enabled');
    await page.uncheck('#excludeBreakglass');
    const preset = key === 'baseline' ? 'unmanaged-contain' : key;
    if (key === 'baseline') {
      await page.locator('.model-load[data-preset="unmanaged-contain"]').click();
    } else {
      await picker.selectOption(preset);
    }
    assert.equal(await picker.inputValue(), preset);
    const { displayName, sessionControls, limitation } = cases[preset];
    assert.deepEqual(JSON.parse(await page.locator('#jsonOut').textContent()), {
      displayName, state: 'enabledForReportingButNotEnforced',
      conditions: {
        users: { includeUsers: ['All'], excludeGroups: ['<YOUR-BREAKGLASS-GROUP-ID>'] },
        applications: { includeApplications: ['All'] },
        clientAppTypes: ['browser'],
      },
      grantControls: { operator: 'OR', builtInControls: ['mfa'] },
      sessionControls,
    });
    const summary = await page.locator('#summary').textContent();
    assert.match(summary, /all users .*excluding your break-glass group.*all cloud apps from a browser/);
    assert.match(summary, /report-only/);
    assert.match(summary, preset === 'unmanaged-mdca'
      ? /Defender for Cloud Apps .*blockDownloads/
      : /sign-in frequency every 4 hours.*browser session never persistent/);
    assert.ok(await page.locator('#presetInfo').isVisible());
    assert.match(await picker.locator('option:checked').textContent(), /Browser sessions on all devices/);
    const scenario = await page.locator('#presetScenario').innerText();
    assert.match(scenario, /managed and unmanaged devices.*no device filter/);
    assert.match(scenario, limitation);
    const licence = await page.locator('#presetLicence').innerText();
    assert.match(licence, /Entra ID P1/);
    if (preset === 'unmanaged-mdca') assert.match(licence, /Defender for Cloud Apps/);
  }
  console.log('CA Builder passed both browser presets and the policy 6 shortcut.');
} finally {
  await browser.close();
}
