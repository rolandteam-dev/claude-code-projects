#!/usr/bin/env node
/**
 * Dry run of the agent-page confirmation. Renders the note and checks the
 * From / Reply-To choice. Sends nothing and creates no Follow Up Boss contact.
 *
 *   npm run agent-lead:test
 */
import assert from "node:assert/strict";
import { agentPages } from "../../src/content/agentPages.ts";
import {
  AGENT_LEAD_CONFIRM_TEAM,
  HOME_VALUE_URL,
  HOMES_URL,
  agentLeadConfirmHtml,
  agentLeadConfirmSubject,
  agentLeadConfirmText,
  agentLeadEnvelope,
  claimConfirmationSlot,
  clearConfirmationSlots,
  shouldSendAgentLeadConfirmation,
} from "../../src/lib/agentLead/confirmEmail.ts";

const EXPECTED_EMAIL = {
  "eric-graham": "eric@therolandteam.com",
  "patty-cierley": "patty@therolandteam.com",
  "kate-frihse": "kate@therolandteam.com",
  "anthony-ma": "anthony@therolandteam.com",
  "sylvia-landa": "sylvia@therolandteam.com",
  "nik-sharapov": "nik@therolandteam.com",
  "kenny-chung": "kenny@therolandteam.com",
  "jason-shawver": "jasonshawver@therolandteam.com",
  "lynda-hwang": "lynda@therolandteam.com",
  "misty-sumner": "misty@therolandteam.com",
  "karen-lakes": "karen@therolandteam.com",
  "martine-goldberg": "martine@therolandteam.com",
  "quetza-adame": "quetza@therolandteam.com",
  "shantele-marcum": "shantele@therolandteam.com",
  "angel-angelov": "angel@therolandteam.com",
  "nicole-miller": "nicole@therolandteam.com",
  "liza-rivera": "liza@therolandteam.com",
  "susette-hein": "susette@therolandteam.com",
  "jamie-zahorobsky": "jamie@therolandteam.com",
  "tamika-rutledge": "tamikanicole@therolandteam.com",
  "tamyra-roberts": "tamyra@therolandteam.com",
};

/** The production sender. Same domain as every agent mailbox. */
const VERIFIED_FROM = "The Roland Team <home@therolandteam.com>";

let passed = 0;
function test(name, fn) {
  fn();
  passed++;
  console.log(`ok  ${name}`);
}

test("every agent has the mailbox from the roster", () => {
  assert.equal(agentPages.length, Object.keys(EXPECTED_EMAIL).length);
  for (const agent of agentPages) {
    assert.equal(agent.email, EXPECTED_EMAIL[agent.slug], agent.slug);
    assert.equal(agent.email, agent.email.toLowerCase());
    assert.match(agent.email, /^[a-z0-9.]+@therolandteam.com$/);
  }
});

function assertCleanCopy(label, value) {
  const prose = value.split(HOME_VALUE_URL).join("").replace(/ style="[^"]*"/g, "");
  assert.equal(prose.includes("-"), false, `${label} has a dash outside the home value URL`);
  assert.equal(value.includes("—") || value.includes("–"), false, `${label} has an em dash`);
  assert.equal(/\bbroker(?:ed)?\b/i.test(value), false, `${label} says broker`);
  assert.equal(/\b\d{5}\b/.test(value), false, `${label} has a street ZIP`);
  assert.equal(/[\u{1F300}-\u{1FAFF}]/u.test(value), false, `${label} has an emoji`);
}

test("plain text matches the welcome note exactly", () => {
  const text = agentLeadConfirmText("Jane", "Eric Graham", "eric@therolandteam.com");
  assert.equal(
    text,
    [
      "Hi Jane,",
      "",
      "Welcome to The Roland Team website, and thanks for signing up. I am glad you are here.",
      "",
      `You can browse every home for sale at ${HOMES_URL}. To save favorites, first create your free account on the site using this same email. Then when a home catches your eye, tap the heart to save it. I can see what you save, so I will know what you like and can keep an eye out for you.`,
      "",
      `Whenever you are ready, you can schedule a tour right from any listing, or request a home evaluation at ${HOME_VALUE_URL} to see what your place is worth.`,
      "",
      "Questions anytime? Just reply to this email.",
      "",
      "Eric Graham",
      AGENT_LEAD_CONFIRM_TEAM,
      "eric@therolandteam.com",
    ].join("\n"),
  );
  assertCleanCopy("text", text);
  assert.equal(text.includes(HOMES_URL), true);
  assert.equal(text.includes(HOME_VALUE_URL), true);
});

test("subject welcomes the lead by first name", () => {
  assert.equal(agentLeadConfirmSubject("Jane"), "Welcome, Jane");
  assert.equal(agentLeadConfirmSubject("Ann\nLee"), "Welcome, Ann Lee");
});

test("html is the same note, with the two site links", () => {
  const html = agentLeadConfirmHtml("Jane", "Eric Graham", "Eric@TheRolandTeam.com");
  assert.match(html, /Hi Jane,/);
  assert.match(html, /Welcome to The Roland Team website, and thanks for signing up\. I am glad you are here\./);
  assert.match(html, new RegExp(`href="${HOMES_URL}"`));
  assert.match(html, new RegExp(`href="${HOME_VALUE_URL}"`));
  assert.match(html, />https:\/\/www\.therolandteam\.com\/homes</);
  assert.match(html, />https:\/\/www\.therolandteam\.com\/home-value</);
  assert.match(html, /To save favorites, first create your free account on the site using this same email\./);
  assert.match(html, /Eric Graham<br>The Roland Team at LPT Realty<br>/);
  assert.match(html, /href="mailto:eric@therolandteam.com"/);
  assert.equal(html.includes("<img"), false);
  assertCleanCopy("html", html);

  const nasty = agentLeadConfirmHtml('Ann <img alt="x">', "Eric Graham", "eric@therolandteam.com");
  assert.equal(nasty.includes("<img"), false);
  assert.match(nasty, /Ann &lt;img alt=&quot;x&quot;&gt;/);
});

test("from is the agent when the domain matches, otherwise the team mailbox", () => {
  const eric = agentPages.find((a) => a.slug === "eric-graham");
  const same = agentLeadEnvelope(eric, VERIFIED_FROM);
  assert.equal(same.from, "Eric Graham <eric@therolandteam.com>");
  assert.equal(same.replyTo, "eric@therolandteam.com");

  const other = agentLeadEnvelope(eric, "The Roland Team <home@mail.therolandteam.com>");
  assert.equal(other.from, "Eric Graham <home@mail.therolandteam.com>");
  assert.equal(other.replyTo, "eric@therolandteam.com");

  for (const agent of agentPages) {
    const envelope = agentLeadEnvelope(agent, VERIFIED_FROM);
    assert.equal(envelope.from, `${agent.name} <${agent.email}>`);
    assert.equal(envelope.replyTo, agent.email);
  }
});

test("confirmation is skipped for honeypot, a failed CRM write, or no email", () => {
  assert.equal(shouldSendAgentLeadConfirmation({ fubSent: true, email: "a@b.com", honeypotFilled: false }), true);
  assert.equal(shouldSendAgentLeadConfirmation({ fubSent: true, email: "a@b.com", honeypotFilled: true }), false);
  assert.equal(shouldSendAgentLeadConfirmation({ fubSent: false, email: "a@b.com", honeypotFilled: false }), false);
  assert.equal(shouldSendAgentLeadConfirmation({ fubSent: true, email: "  ", honeypotFilled: false }), false);
});

test("one confirmation per address per 10 minutes", () => {
  clearConfirmationSlots();
  assert.equal(claimConfirmationSlot("Lead@Example.com", 1_000), true);
  assert.equal(claimConfirmationSlot("lead@example.com", 1_000 + 60_000), false);
  assert.equal(claimConfirmationSlot("lead@example.com", 1_000 + 10 * 60 * 1000), true);
  assert.equal(claimConfirmationSlot("  ", 1_000), false);
  clearConfirmationSlots();
});

delete process.env.RESEND_API_KEY;
const { sendAgentLeadConfirmation } = await import("../../src/lib/agentLead/sendConfirmEmail.ts");
const skipped = await sendAgentLeadConfirmation({
  to: "lead@example.com",
  leadFirst: "Jane",
  agent: { name: "Eric Graham", email: "eric@therolandteam.com" },
});
assert.deepEqual(skipped, { sent: false, reason: "email not configured" });
passed++;
console.log("ok  send is skipped when Resend is not configured");

const sample = agentLeadConfirmText("Jane", "Eric Graham", "eric@therolandteam.com");
const sampleEnvelope = agentLeadEnvelope(
  agentPages.find((a) => a.slug === "eric-graham"),
  VERIFIED_FROM,
);
console.log(`\n${passed} checks passed. Sample (not sent):\n`);
console.log(`From: ${sampleEnvelope.from}`);
console.log(`Reply-To: ${sampleEnvelope.replyTo}`);
console.log(`Subject: ${agentLeadConfirmSubject("Jane")}`);
console.log(sample);
