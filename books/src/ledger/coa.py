"""Chart of accounts, named the way Simple Numbers presents it.

Account codes are internal. Report lines use `name` and the colon path.
Accounts marked historical had activity before the October 2026 close and stay
on the chart. Inactive accounts are the legacy personal balances; they are
kept and not deleted.
"""

from __future__ import annotations

from dataclasses import dataclass, field


@dataclass
class CoaNode:
    code: str
    name: str
    type: str
    section: str
    normal: str
    postable: bool = True
    active: bool = True
    historical: bool = False
    children: list[CoaNode] = field(default_factory=list)


def _h(
    code: str,
    name: str,
    type: str,
    section: str,
    normal: str,
    children: list[CoaNode],
    *,
    postable: bool = False,
    active: bool = True,
    historical: bool = False,
) -> CoaNode:
    return CoaNode(
        code, name, type, section, normal, postable, active, historical, children
    )


def _a(
    code: str,
    name: str,
    type: str,
    section: str,
    normal: str,
    *,
    active: bool = True,
    historical: bool = False,
    children: list[CoaNode] | None = None,
    postable: bool = True,
) -> CoaNode:
    return CoaNode(
        code,
        name,
        type,
        section,
        normal,
        postable,
        active,
        historical,
        children or [],
    )


INC = "income"
COGS = "cogs"
EXP = "expense"
OI = "other_income"
OE = "other_expense"
DR = "debit"
CR = "credit"

CHART: list[CoaNode] = [
    _h(
        "inc.commission",
        "Commission Income",
        INC,
        INC,
        CR,
        [
            _h(
                "inc.owner",
                "Owner Commission Income",
                INC,
                INC,
                CR,
                [
                    _a("inc.owner.buyer", "Buyer Income", INC, INC, CR, historical=True),
                    _a("inc.owner.lease", "Lease Income", INC, INC, CR),
                    _a("inc.owner.listing", "Listing Income", INC, INC, CR, historical=True),
                    _a("inc.owner.referral", "Referral Income", INC, INC, CR),
                    _a("inc.owner.fees", "Transaction Fees", INC, INC, CR, historical=True),
                ],
            ),
            _h(
                "inc.soi",
                "SOI - Team Commission Income",
                INC,
                INC,
                CR,
                [
                    _a("inc.soi.buyer", "Buyer Income", INC, INC, CR),
                    _a("inc.soi.lease", "Lease Income", INC, INC, CR),
                    _a("inc.soi.referral", "Referral Income", INC, INC, CR),
                ],
            ),
            _h(
                "inc.team",
                "Team Commission Income",
                INC,
                INC,
                CR,
                [
                    _a("inc.team.buyer", "Buyer Income", INC, INC, CR),
                    _a("inc.team.listing", "Listing Income", INC, INC, CR),
                    _a("inc.team.referral", "Referral Income", INC, INC, CR),
                    _a("inc.team.fees", "Transaction Fees", INC, INC, CR),
                ],
            ),
        ],
    ),
    _a("inc.ask", "Ask Income", INC, INC, CR),
    _a("inc.uncat", "Uncategorized Commission Income", INC, INC, CR),
    _h(
        "cogs.cos",
        "Cost of Sale",
        COGS,
        COGS,
        DR,
        [
            _h(
                "cogs.broker",
                "Broker Fees",
                COGS,
                COGS,
                DR,
                [
                    _a(
                        "cogs.broker.commission",
                        "Broker Commission",
                        COGS,
                        COGS,
                        DR,
                        historical=True,
                    ),
                    _a("cogs.broker.rm", "RM Fee", COGS, COGS, DR),
                    _a("cogs.broker.fee", "Transaction Fee", COGS, COGS, DR),
                ],
            ),
            _h(
                "cogs.other",
                "Other COS",
                COGS,
                COGS,
                DR,
                [_a("cogs.other.bonus", "Agent Bonus", COGS, COGS, DR)],
            ),
            _h(
                "cogs.soi",
                "SOI - Commissions Paid Out",
                COGS,
                COGS,
                DR,
                [
                    _a("cogs.soi.buyer", "Buyer Agent", COGS, COGS, DR),
                    _a("cogs.soi.lease", "Lease Agent", COGS, COGS, DR),
                    _a("cogs.soi.referral", "Referral Agent", COGS, COGS, DR),
                    _h(
                        "cogs.soi.referrals",
                        "Referrals Paid",
                        COGS,
                        COGS,
                        DR,
                        [_a("cogs.soi.referrals.zillow", "Zillow", COGS, COGS, DR)],
                    ),
                ],
            ),
            _h(
                "cogs.team",
                "Team - Commissions Paid Out",
                COGS,
                COGS,
                DR,
                [
                    _a("cogs.team.buyer", "Buyer Agent", COGS, COGS, DR),
                    _a("cogs.team.listing", "Listing Agent", COGS, COGS, DR),
                    _a("cogs.team.referral", "Referral Agent", COGS, COGS, DR),
                    _h(
                        "cogs.team.referrals",
                        "Referrals Paid",
                        COGS,
                        COGS,
                        DR,
                        [
                            _a("cogs.team.referrals.other", "Other Referral", COGS, COGS, DR),
                            _a("cogs.team.referrals.zillow", "Zillow", COGS, COGS, DR),
                        ],
                    ),
                    _a("cogs.team.showing", "Showing Partner", COGS, COGS, DR),
                ],
            ),
        ],
    ),
    _a(
        "cogs.legacy",
        "Commissions Paid Out",
        COGS,
        COGS,
        DR,
        active=False,
        historical=True,
    ),
    _a("exp.ask", "Ask Expenses", EXP, EXP, DR),
    _h(
        "exp.lead",
        "Lead Gen/Marketing",
        EXP,
        EXP,
        DR,
        [
            _h(
                "exp.lead.ent",
                "Entertainment/Other",
                EXP,
                EXP,
                DR,
                [
                    _a("exp.lead.ent.entertainment", "Entertainment", EXP, EXP, DR),
                    _a("exp.lead.ent.meals", "Meals", EXP, EXP, DR),
                ],
            ),
            _h(
                "exp.lead.ads",
                "General Advertising",
                EXP,
                EXP,
                DR,
                [
                    _a("exp.lead.ads.general", "Advertising/Marketing", EXP, EXP, DR),
                    _a("exp.lead.ads.client", "Client Appreciation", EXP, EXP, DR),
                    _a(
                        "exp.lead.ads.ilg",
                        "Internet Lead Gen",
                        EXP,
                        EXP,
                        DR,
                        postable=True,
                        children=[
                            _a("exp.lead.ads.ilg.facebook", "Facebook", EXP, EXP, DR),
                            _a("exp.lead.ads.ilg.fello", "Fello", EXP, EXP, DR),
                            _a("exp.lead.ads.ilg.google", "Google Ads", EXP, EXP, DR),
                            _a("exp.lead.ads.ilg.mojo", "Mojo", EXP, EXP, DR),
                            _a("exp.lead.ads.ilg.redx", "RedX", EXP, EXP, DR),
                            _a("exp.lead.ads.ilg.ylopo", "Ylopo", EXP, EXP, DR),
                            _a("exp.lead.ads.ilg.zbuyer", "ZBuyer", EXP, EXP, DR),
                            _a("exp.lead.ads.ilg.zillow", "Zillow", EXP, EXP, DR),
                        ],
                    ),
                    _a("exp.lead.ads.print", "Print/Direct Mail", EXP, EXP, DR),
                    _a(
                        "exp.lead.ads.sponsor",
                        "Sponsorship",
                        EXP,
                        EXP,
                        DR,
                        historical=True,
                    ),
                ],
            ),
            _h(
                "exp.lead.listing",
                "Listing/Property Fees",
                EXP,
                EXP,
                DR,
                [
                    _a("exp.lead.listing.repairs", "General Repairs", EXP, EXP, DR),
                    _a("exp.lead.listing.photo", "Photography", EXP, EXP, DR),
                    _a("exp.lead.listing.staging", "Staging", EXP, EXP, DR),
                ],
            ),
        ],
    ),
    _h(
        "exp.staff",
        "Management & Admin Staff",
        EXP,
        EXP,
        DR,
        [
            _h(
                "exp.staff.ben",
                "Benefits/Processing",
                EXP,
                EXP,
                DR,
                [
                    _a("exp.staff.ben.medical", "Medical Expenses", EXP, EXP, DR),
                    _a("exp.staff.ben.processing", "Payroll Processing", EXP, EXP, DR),
                    _h(
                        "exp.staff.ben.taxes",
                        "Payroll Taxes",
                        EXP,
                        EXP,
                        DR,
                        [
                            _a(
                                "exp.staff.ben.taxes.er",
                                "Payroll Taxes (Employer Paid)",
                                EXP,
                                EXP,
                                DR,
                            )
                        ],
                    ),
                ],
            ),
            _a(
                "exp.staff.contract",
                "Contract Labor",
                EXP,
                EXP,
                DR,
                postable=True,
                children=[
                    _a("exp.staff.contract.ops", "Operations", EXP, EXP, DR),
                    _a("exp.staff.contract.recruiter", "Recruiter", EXP, EXP, DR),
                    _a(
                        "exp.staff.contract.tc",
                        "Transaction Coordinator",
                        EXP,
                        EXP,
                        DR,
                    ),
                    _a("exp.staff.contract.va", "Virtual Assistant", EXP, EXP, DR),
                    _a(
                        "exp.staff.contract.showing",
                        "Showing Specialist",
                        EXP,
                        EXP,
                        DR,
                        active=False,
                        historical=True,
                    ),
                ],
            ),
            _h(
                "exp.staff.sal",
                "Salaries",
                EXP,
                EXP,
                DR,
                [
                    _h(
                        "exp.staff.sal.mm",
                        "Mike & Molly Pay",
                        EXP,
                        EXP,
                        DR,
                        [
                            _a("exp.staff.sal.mm.tax", "Tax Expense", EXP, EXP, DR),
                            _a("exp.staff.sal.mm.wages", "Wages", EXP, EXP, DR),
                        ],
                    )
                ],
            ),
        ],
    ),
    _h(
        "exp.oh",
        "Overhead Expenses",
        EXP,
        EXP,
        DR,
        [
            _h(
                "exp.oh.auto",
                "Automobile",
                EXP,
                EXP,
                DR,
                [
                    _a("exp.oh.auto.maint", "Auto Maintenance", EXP, EXP, DR),
                    _a("exp.oh.auto.fuel", "Fuel", EXP, EXP, DR),
                    _a("exp.oh.auto.park", "Parking/Tolls/Taxis", EXP, EXP, DR),
                ],
            ),
            _h(
                "exp.oh.comm",
                "Communication/Technology",
                EXP,
                EXP,
                DR,
                [
                    _a("exp.oh.comm.internet", "Internet/Hosting/Email", EXP, EXP, DR),
                    _a("exp.oh.comm.phone", "Telephone Services", EXP, EXP, DR),
                    _a(
                        "exp.oh.comm.web",
                        "Website Maintenance/Software",
                        EXP,
                        EXP,
                        DR,
                        postable=True,
                        children=[
                            _a("exp.oh.comm.web.aiprm", "Aiprm Corp", EXP, EXP, DR),
                            _a("exp.oh.comm.web.buzz", "Buzzsprout", EXP, EXP, DR),
                            _a("exp.oh.comm.web.call", "Call Action", EXP, EXP, DR),
                            _a("exp.oh.comm.web.chatgpt", "ChatGPT", EXP, EXP, DR),
                            _a("exp.oh.comm.web.fub", "Follow Up Boss", EXP, EXP, DR),
                            _a("exp.oh.comm.web.kajabi", "Kajabi", EXP, EXP, DR),
                            _a("exp.oh.comm.web.mailchimp", "Mailchimp", EXP, EXP, DR),
                            _a("exp.oh.comm.web.qbo", "QuickBooks", EXP, EXP, DR),
                            _a("exp.oh.comm.web.showing", "ShowingTime", EXP, EXP, DR),
                            _a("exp.oh.comm.web.trading", "TradingView", EXP, EXP, DR),
                            _a("exp.oh.comm.web.twilio", "Twilio", EXP, EXP, DR),
                            _a("exp.oh.comm.web.zapier", "Zapier", EXP, EXP, DR),
                        ],
                    ),
                ],
            ),
            _h(
                "exp.oh.edu",
                "Education/Dues",
                EXP,
                EXP,
                DR,
                [
                    _a("exp.oh.edu.books", "Books/Audio-Visual/Subscription", EXP, EXP, DR),
                    _a("exp.oh.edu.coach", "Coaching/Consulting", EXP, EXP, DR),
                    _a("exp.oh.edu.dues", "Dues", EXP, EXP, DR),
                    _a("exp.oh.edu.training", "Education/Training", EXP, EXP, DR),
                    _a("exp.oh.edu.travel", "Travel", EXP, EXP, DR),
                ],
            ),
            _h(
                "exp.oh.equip",
                "Equipment/Furnishings",
                EXP,
                EXP,
                DR,
                [_a("exp.oh.equip.small", "Equipment (small)", EXP, EXP, DR)],
            ),
            _h(
                "exp.oh.ins",
                "Insurance",
                EXP,
                EXP,
                DR,
                [
                    _a("exp.oh.ins.auto", "Auto Insurance", EXP, EXP, DR),
                    _a("exp.oh.ins.property", "Property/Liability Insurance", EXP, EXP, DR),
                ],
            ),
            _h(
                "exp.oh.legal",
                "Legal & Professional Services",
                EXP,
                EXP,
                DR,
                [
                    _a("exp.oh.legal.accounting", "Accounting & Tax Prep", EXP, EXP, DR),
                    _a("exp.oh.legal.legal", "Legal Fees", EXP, EXP, DR),
                ],
            ),
            _h(
                "exp.oh.occ",
                "Occupancy",
                EXP,
                EXP,
                DR,
                [
                    _a("exp.oh.occ.rent", "Rent", EXP, EXP, DR),
                    _a("exp.oh.occ.repairs", "Repairs & Maintenance", EXP, EXP, DR),
                ],
            ),
            _h(
                "exp.oh.sup",
                "Supplies/Office Expense",
                EXP,
                EXP,
                DR,
                [
                    _a("exp.oh.sup.bank", "Bank Charges & Fees", EXP, EXP, DR),
                    _a("exp.oh.sup.ops", "Office Operations", EXP, EXP, DR),
                    _a("exp.oh.sup.supplies", "Office Supplies/Consumables", EXP, EXP, DR),
                    _a("exp.oh.sup.recruiting", "Recruiting", EXP, EXP, DR),
                ],
            ),
        ],
    ),
    _a("oi.warranty", "Home Warranty Income", OI, OI, CR),
    _a("oi.flip", "Investment (Flip) Income", OI, OI, CR),
    _a("oi.msa", "MSA Income", OI, OI, CR),
    _a("oi.other", "Other Income", OI, OI, CR),
    _a("oi.revshare", "Revenue Share", OI, OI, CR),
    _a("oe.charity", "Charitable Contributions", OE, OE, DR),
    _a("bs.bank.8000", "WF Business Checking (8000)", "bank", "asset", DR),
    _a("bs.bank.5283", "WF Charity (5283)", "bank", "asset", DR),
    _a("bs.bank.2174", "WF Company Card (2174)", "bank", "asset", DR),
    _a("bs.bank.6641", "WF Payroll (6641)", "bank", "asset", DR),
    _a("bs.bank.1465", "WF Initiate Business Checking (1465)", "bank", "asset", DR),
    _a("bs.bank.3105", "WF Initiate Business Checking (3105)", "bank", "asset", DR),
    _a("bs.bank.3091", "WF Initiate Business Checking (3091)", "bank", "asset", DR),
    _a(
        "bs.bank.8801",
        "Commercial Checking (8801)",
        "bank",
        "asset",
        DR,
        active=False,
        historical=True,
    ),
    _a(
        "bs.personal",
        "Personal Purchases",
        "asset",
        "asset",
        DR,
        active=False,
        historical=True,
    ),
    _a("bs.clothing", "Clothing", "asset", "asset", DR, active=False, historical=True),
    _a("bs.ar", "Accounts Receivable", "asset", "asset", DR, historical=True),
    _a("bs.advance", "Commission Advance", "asset", "asset", DR, historical=True),
    _a("bs.loans", "Loans to others", "asset", "asset", DR, historical=True),
    _a("bs.uncat", "Uncategorized Asset", "asset", "asset", DR, historical=True),
    _h(
        "bs.fa",
        "Fixed Assets",
        "asset",
        "asset",
        DR,
        [
            _a(
                "bs.fa.accum",
                "Accumulated depreciation",
                "contra_asset",
                "asset",
                CR,
            ),
            _a("bs.fa.tools", "Tools, machinery, and equipment", "asset", "asset", DR),
            _a("bs.fa.vehicles", "Vehicles", "asset", "asset", DR),
        ],
    ),
    _a("bs.cc.amex", "AMEX Business Platinum CC", "credit_card", "liability", CR),
    _a("bs.cc.wf.5166", "WF Signify Business Essential Card (5166)", "credit_card", "liability", CR),
    _a(
        "bs.cc.amex_personal",
        "AMEX Personal",
        "credit_card",
        "liability",
        CR,
        active=False,
        historical=True,
    ),
    _a(
        "bs.cc.personal",
        "Personal Card",
        "credit_card",
        "liability",
        CR,
        active=False,
        historical=True,
    ),
    _a("eq.open", "Opening balance equity", "equity", "equity", CR),
    _a("eq.personal", "Ownership Personal Expense", "equity", "equity", DR),
    _a("eq.retained", "Retained Earnings", "equity", "equity", CR),
    _a("eq.shareholders", "Shareholders' equity", "equity", "equity", CR),
    _a("eq.contributions", "Contributions", "equity", "equity", CR),
    _h(
        "eq.dist",
        "Distributions",
        "equity",
        "equity",
        DR,
        [_a("eq.dist.schwab", "Schwab Brokerage", "equity", "equity", DR)],
    ),
]


ASK_CODES = frozenset({"inc.ask", "exp.ask"})
EQUITY_SECTION = "equity"

# In-scope feed masks. 2009 is the other suffix that posts to the same card.
MASK_TO_CODE = {
    "8000": "bs.bank.8000",
    "5283": "bs.bank.5283",
    "2174": "bs.bank.2174",
    "6641": "bs.bank.6641",
    "1465": "bs.bank.1465",
    "3105": "bs.bank.3105",
    "3091": "bs.bank.3091",
    "3007": "bs.cc.amex",
    "2009": "bs.cc.amex",
    "5166": "bs.cc.wf.5166",
}


def walk(nodes: list[CoaNode] | None = None):
    for node in nodes if nodes is not None else CHART:
        yield node
        yield from walk(node.children)
