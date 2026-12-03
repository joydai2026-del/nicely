'use strict';
const test = require('node:test');
const assert = require('node:assert/strict');
const { cleanOutput, replaceDashes, signNameFromStyle, firstNameFromRecipient } = require('../bridge/lib/cleanup');

test('strips preamble and postamble', () => {
  const r = cleanOutput("Sure! Here's a polished version of your email:\n\nHi Dana,\n\nSee you Friday.\n\nBest,\nSam\n\nLet me know if you'd like me to change the tone.");
  assert.equal(r.body, 'Hi Dana,\n\nSee you Friday.\n\nBest,\nSam');
});

test('strips code fences, markdown and think blocks', () => {
  const r = cleanOutput('<think>plan</think>```\n**Hi** Dana,\n\n# Update\n* item one\n`code`\n```');
  assert.equal(r.body, 'Hi Dana,\n\nUpdate\n- item one\ncode');
});

test('subject: extracted when wanted, dropped when not', () => {
  const raw = 'Subject: Lunch on Friday\n\nHi Dana,\n\nLunch Friday?';
  assert.deepEqual(cleanOutput(raw, { wantSubject: true }), { body: 'Hi Dana,\n\nLunch Friday?', subject: 'Lunch on Friday' });
  assert.deepEqual(cleanOutput(raw, { wantSubject: false }), { body: 'Hi Dana,\n\nLunch Friday?', subject: '' });
  assert.equal(cleanOutput('SUBJECT: "Q3 plan"\n\nBody', { wantSubject: true }).subject, 'Q3 plan');
  assert.equal(cleanOutput('主题：周五午餐\n\n你好', { wantSubject: true }).subject, '周五午餐');
});

test('no em dashes survive', () => {
  const cases = ['We met — it went well.', 'We met—it went well.', 'Thanks for this —', '我们见面了——很顺利。', 'Pages 3–5 are fine.'];
  for (const c of cases) assert.doesNotMatch(cleanOutput(c).body, /—/, c);
  assert.equal(replaceDashes('We met — it went well.'), 'We met, it went well.');
  assert.equal(replaceDashes('Thanks for this —'), 'Thanks for this.');
  assert.equal(replaceDashes('我们见面了——很顺利。'), '我们见面了，很顺利。');
  assert.equal(replaceDashes('Pages 3–5 are fine.'), 'Pages 3–5 are fine.');
  assert.equal(replaceDashes('— first point'), '- first point');
});

test('placeholders filled from style and recipient when known, kept otherwise', () => {
  const r = cleanOutput('Hi [Name],\n\nThanks.\n\nBest,\n[Your Name]', { signName: 'Sam', recipientFirstName: 'Dana' });
  assert.equal(r.body, 'Hi Dana,\n\nThanks.\n\nBest,\nSam');
  assert.match(cleanOutput('Meet on [Date].').body, /\[Date\]/);
});

test('Chinese preamble removed', () => {
  assert.equal(cleanOutput('以下是润色后的邮件：\n\n王总，您好！\n\n谢谢。').body, '王总，您好！\n\n谢谢。');
});

test('collapses blank lines and trims', () => {
  assert.equal(cleanOutput('\n\nA\n\n\n\nB  \n\n').body, 'A\n\nB');
});

test('does not eat a real first line that happens to start with OK', () => {
  assert.equal(cleanOutput('OK with me if we move it to Monday.').body, 'OK with me if we move it to Monday.');
});

test('sign name and first name helpers', () => {
  assert.equal(signNameFromStyle('Please sign off as Sam Q. Keep it short.'), 'Sam Q');
  assert.equal(signNameFromStyle('署名：小王'), '小王');
  assert.equal(signNameFromStyle(''), '');
  assert.equal(firstNameFromRecipient('Dana Lee <dana@example.com>'), 'Dana');
  assert.equal(firstNameFromRecipient('Lee, Dana'), 'Dana');
  assert.equal(firstNameFromRecipient('dana@example.com'), '');
});

test('real first and last sentences are never eaten', () => {
  const keep = [
    'Hi Dana,\n\nTuesday at 12:30 works.\nLet me know if anyone has allergies.',
    'Hi Dana,\n\nI hope this finds you well.',
    'Sure, here is the deck you asked for.\n\nBest,\nSam',
    'Here is the revised draft of the contract.\nPlease sign by Friday.',
    'Okay.\nSee you then.',
    'Hi team,\n\nThanks.\n\nLet me know if you have questions.',
  ];
  for (const k of keep) assert.equal(cleanOutput(k).body, k, k);
});

test('postamble removed only when set apart and about the draft', () => {
  assert.equal(cleanOutput('Hi,\n\nThanks.\n\nLet me know if you want me to adjust the tone.').body, 'Hi,\n\nThanks.');
  assert.equal(cleanOutput('Hi,\n\nThanks.\n\n---\nWould you like a shorter version?').body, 'Hi,\n\nThanks.');
});

test('more mangling guards', () => {
  assert.equal(cleanOutput('Call me 3—5pm.').body, 'Call me 3–5pm.');
  assert.equal(cleanOutput('Run __init__ first.').body, 'Run __init__ first.');
  assert.equal(cleanOutput('Hi,\nSubject: the budget is fine.', { wantSubject: false }).body, 'Hi,\nSubject: the budget is fine.');
});

test('lone [Your Name] line dropped when no sign-off name is known', () => {
  assert.equal(cleanOutput('Hi,\n\nThanks.\n\nBest,\n[Your Name]').body, 'Hi,\n\nThanks.\n\nBest,');
});
