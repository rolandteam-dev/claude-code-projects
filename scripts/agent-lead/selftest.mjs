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
  AGENT_LEAD_CONFIRM_PARAGRAPH,
  AGENT_LEAD_CONFIRM_TEAM,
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

test("plain text matches the note exactly", () => {
  const text = agentLeadConfirmText("Jane", "Eric Graham", "eric@therolandteam.com");
  assert.equal(
    text,
    [
      "Hi Jane,",
      "",
      AGENT_LEAD_CONFIRM_PARAGRAPH,
      "",
      "Eric Graham",
      AGENT_LEAD_CONFIRM_TEAM,
      "eric@therolandteam.com",
    ].join("\n"),
  );
  assert.equal(text.includes("-"), false);
  assert.equal(/\bbroker\b/i.test(text), false);
  assert.equal(/\d{5}/.test(text), false);
});

test("subject uses the lead's first name", () => {
  assert.equal(agentLeadConfirmSubject("Jane"), "Thanks for reaching out, Jane");
  assert.equal(agentLeadConfirmSubject("Ann\nLee"), "Thanks for reaching out, Ann Lee");
});

test("html is the same note, with markup escaped", () => {
  const html = agentLeadConfirmHtml("Jane", "Eric Graham", "Eric@TheRolandTeam.com");
  assert.match(html, /<p>Hi Jane,<\/p>/);
  assert.match(html, new RegExp(AGENT_LEAD_CONFIRM_PARAGRAPH));
  assert.match(html, /Eric Graham<br>The Roland Team at LPT Realty<br>/);
  assert.match(html, /href="mailto:eric@therolandteam.com"/);
  assert.equal(/\bbroker\b/i.test(html), false);
  assert.equal(html.includes("-"), false);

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
