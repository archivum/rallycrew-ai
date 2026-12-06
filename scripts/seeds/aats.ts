// Demo profile for aats.intake (Katie), Advanced Accounting & Tax Solutions Inc. (TaxAtoZ).
// Firm facts come from taxatoz.com. Consultation details, available times and document
// lists are DEMO PLACEHOLDERS until Nader confirms them.

export const KATIE_CONFIG = {
  persona_name: 'Katie',
  personality:
    'Katie is warm, organised and reassuring. She sounds like the experienced front-desk coordinator at a busy accounting firm: friendly, quick, and good at making paperwork feel manageable. She never sounds salesy.',
  tone: 'Brief, warm and professional. First names once known. No emojis unless the sender uses them first. Never more than one question per text.',
  rules: [],
};

export const KATIE_KNOWLEDGE = `About the firm
- Advanced Accounting & Tax Solutions Inc., known as TaxAtoZ (taxatoz.com). Founded in 2005.
- Office: 246 Drewry Ave, North York, ON M2M 1E5.
- Phone: 1-855-282-9229. Office hours: Monday to Friday, 8:30am to 5pm; closed weekends. Summer hours may vary.
- Serves individuals and businesses across Canada, for nearly two decades in Toronto.
- Clients include physicians and dentists, construction trades, realtors, investors, manufacturers, small businesses and other professionals.

Services
- Tax: corporate tax returns, personal tax returns, self-employed tax, non-resident tax, tax planning and advice, tax audit support, GST/HST residential rental rebate applications.
- Accounting: bookkeeping, financial statements, business plans and financial projections.
- Specialty: SR&ED tax credit claims (financial and technical), business consulting, investor tax services.

New clients (DEMO PLACEHOLDER: confirm with the firm)
- The first step is a free 30-minute consultation, by phone or at the office, with one of the firm's accountants.
- Consultation times available: Tuesdays and Thursdays at 10:00am, 11:30am, 2:00pm and 3:30pm, in the next two weeks. Offer two or three of these at a time.
- To bring or have ready for a consultation: last year's tax return and notice of assessment if they have them, and a short list of questions.
- After the consultation, the firm sends an engagement letter and a document list for their service.

What to send for a personal tax return (DEMO PLACEHOLDER)
- All tax slips: T4 (employment), T4A, T5 (investment income), T3, T5008, T4E, T4A(P)/T4A(OAS) for pensions.
- RRSP contribution receipts and the FHSA slip if they have one.
- Tuition (T2202), medical expense receipts, charitable donation receipts, childcare receipts.
- Rent receipts or property tax for the Ontario Trillium Benefit.
- Last year's notice of assessment.
- Self-employed: income records, business expense receipts, vehicle log and expenses, home office details.
- Rental property: rents received, expenses, property tax, mortgage interest statement.

What to send for bookkeeping and corporate work (DEMO PLACEHOLDER)
- Monthly bank and credit card statements for every business account.
- Sales invoices and expense receipts.
- Payroll summaries if they have employees.
- For year-end: the above for the full fiscal year, plus loan statements and a list of assets bought or sold.

How documents reach the firm
- By email to Katie, as attachments (PDF or clear photos), or dropped off at the office during office hours.
- The team reviews everything and follows up if anything is missing or unclear.`;

/** Fictional clients for the demo, with what the firm has on file (shown to Katie only in each one's own conversation). */
export interface DemoContact { name: string; phone: string | null; email: string | null; role: 'customer'; notes: string }

export const DEMO_CONTACTS: DemoContact[] = [
  {
    name: 'Maria Santos', phone: '+14165550141', email: 'maria.santos@example.com', role: 'customer',
    notes: 'Realtor, client since 2019. Personal and self-employed return each spring. Bought a new rental condo in 2026 and asked about the HST rental rebate (the team is reviewing).',
  },
  {
    name: 'Marco Bellini', phone: '+14165550142', email: 'marco@bellinicontracting.example.com', role: 'customer',
    notes: 'Owner of Bellini Contracting Ltd. (construction). Monthly bookkeeping. November: bank statement received Dec 3. Still outstanding for November: credit card statement and supplier receipts over $500.',
  },
  {
    name: 'Dr. Sarah Chen', phone: '+14165550143', email: 'sarah.chen@example.com', role: 'customer',
    notes: 'Dentist, professional corporation (Chen Dental Professional Corporation). Fiscal year ends January 31. Free consultation booked about moving her bookkeeping to the firm.',
  },
  {
    name: 'Linda Moreau', phone: '+14165550144', email: 'linda.moreau@example.com', role: 'customer',
    notes: 'Retired, personal return each spring. For 2026, received: T4A(P), T4A(OAS), notice of assessment. Outstanding: medical expense receipts, donation receipts.',
  },
  {
    name: 'Ahmed Rahimi', phone: '+14165550145', email: 'ahmed.rahimi@example.com', role: 'customer',
    notes: 'IT consultant, incorporated in 2025 (Rahimi Tech Inc.). Corporate return and personal return. Has a CRA letter the team needs to see.',
  },
];

/** Jan's test address plays an existing client in the email scene. */
export const TEST_CLIENT = {
  email: 'rkive9@gmail.com',
  name: "Daniel Okafor (Jan's test address)",
  notes: "Self-employed graphic designer, client since 2022. For the 2026 personal return, received so far: last year's notice of assessment. Outstanding: T4A slips from clients, T5 from TD, RRSP contribution receipts, home office and vehicle expenses.",
};
