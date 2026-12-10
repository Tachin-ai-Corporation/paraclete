// Tests for dashboard/components/addon-links.js: sidebar and overview presentation helpers for
// installed optional departmental add-ons.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { addonLabel, addonNavLinks, addonOverviewEntries } from '../../../dashboard/components/addon-links.js';

test('addonLabel resolves custom labels, known labels, and title-cased fallbacks', () => {
  assert.equal(addonLabel('support_desk'), 'Support Desk');
  assert.equal(addonLabel('legal_desk'), 'Legal Desk');
  assert.equal(addonLabel('knowledge_desk'), 'Knowledge Desk');
  assert.equal(addonLabel('finance_desk'), 'Finance Desk');
  assert.equal(addonLabel('legal_desk', { label: 'Corporate Legal' }), 'Corporate Legal');
});

test('addonNavLinks and addonOverviewEntries format installed add-ons safely', () => {
  const addons = {
    support_desk: { installed: true, status: 'ready', version: 'v0.1.0', url: 'https://support.example.com' },
    legal_desk: { installed: true, status: 'ready', version: 'v0.2.0', url: 'https://legal.example.com', custom_domain: 'legal.example.com' },
    unready: { installed: true, status: 'ready', url: null },
    off: { installed: false, url: 'https://off.example.com' },
  };
  assert.deepEqual(addonNavLinks(addons), [
    { key: 'support_desk', label: 'Support Desk', url: 'https://support.example.com', title: 'Open Support Desk (v0.1.0)' },
    { key: 'legal_desk', label: 'Legal Desk', url: 'https://legal.example.com', title: 'Open Legal Desk (v0.2.0)' },
  ]);
  assert.deepEqual(addonOverviewEntries(addons), [
    { key: 'support_desk', label: 'Support Desk', status: 'ready', version: 'v0.1.0', url: 'https://support.example.com', custom_domain: null },
    { key: 'legal_desk', label: 'Legal Desk', status: 'ready', version: 'v0.2.0', url: 'https://legal.example.com', custom_domain: 'legal.example.com' },
    { key: 'unready', label: 'Unready', status: 'ready', version: null, url: null, custom_domain: null },
  ]);
});
