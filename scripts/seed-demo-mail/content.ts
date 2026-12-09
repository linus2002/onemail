/**
 * Work emails for the seeded Demo Company mailboxes: 30 topics, each filled in with details for the person
 * receiving it (their clients, sites, projects and figures), so no two people get the same message.
 * Text stays within plain ASCII so it fits any database encoding.
 */
import { barChart, csv, docx, ics, pdf, text, xlsx, type SampleFile } from "./files";

export type Dept = "Management" | "HR" | "Finance" | "Marketing" | "Support" | "IT" | "Procurement" | "Sales" | "Engineering" | "Logistics";
export type Person = { name: string; first: string; email: string; dept: Dept; title: string };
export type Draft = { subject: string; paragraphs: string[]; files: SampleFile[]; priority?: "high" | "normal" };

export const ROLES: Record<string, { dept: Dept; title: string }> = {
  "admin": { dept: "Management", title: "Operations Director" },
  "nicka.masusi": { dept: "HR", title: "HR Generalist" },
  "esther.chiong": { dept: "Finance", title: "Finance Manager" },
  "kriscel.calbayar": { dept: "Marketing", title: "Marketing Lead" },
  "dhebbie.rillera": { dept: "Support", title: "Customer Support Lead" },
  "suman.bala": { dept: "IT", title: "IT Systems Administrator" },
  "ana.otucan": { dept: "Procurement", title: "Procurement Officer" },
  "ryan.aninon": { dept: "Sales", title: "Account Executive" },
  "daniel.cruz": { dept: "Engineering", title: "Senior Software Engineer" },
  "michael.uy": { dept: "Finance", title: "Senior Accountant" },
  "jimmy.saturinas": { dept: "Logistics", title: "Warehouse Supervisor" },
  "abegail.aspa": { dept: "HR", title: "Talent Acquisition Specialist" },
  "shekaina.lapitan": { dept: "Marketing", title: "Content and Social Media Specialist" },
  "reynan.cuenca": { dept: "Sales", title: "Regional Sales Manager" },
  "jessa.teruel": { dept: "Support", title: "Customer Success Specialist" },
  "jefferson.basaysay": { dept: "IT", title: "IT Support Engineer" },
};

const SITES = ["Cebu", "Davao", "Makati", "Iloilo", "Cagayan de Oro", "Bacolod", "Pasig", "Taguig", "Clark", "Batangas", "Laguna", "Baguio", "Zamboanga", "General Santos", "Tacloban", "Dumaguete", "Quezon City", "Pampanga"];
const CLIENTS = ["Mabuhay Foods Corp.", "Northwind Retail PH", "Island Pharma Distributors", "Bayanihan Logistics", "Luzon Agri Supply", "Pacific Rim Hotels", "Visayas Medical Center", "Metro Build Contractors", "SunPeak Solar", "Harbor Point Trading", "Kalayaan Telecom", "Golden Grain Mills", "Coral Bay Resorts", "Summit Learning Academy", "Riverstone Realty", "Tala Fintech", "Del Monte Fresh Market", "Aurora Clinics"];
const VENDORS = ["OfficeHub Supplies", "PrimeTech Computers", "SafePack Materials", "BrightPrint Services", "CleanPro Facilities", "SkyLink Internet", "Apex Furniture", "GreenLeaf Catering", "FastTrack Couriers", "SecureGuard Agency", "DataVault Storage", "PowerGrid Electrical", "AquaPure Water", "MetroFleet Rentals", "PixelWorks Studio", "LearnRight Training", "SteelCore Racks", "CoolBreeze Aircon"];
const PROJECTS = ["Project Aurora", "Project Mangrove", "Project Sampaguita", "Project Habagat", "Project Taal", "Project Banaue", "Project Mayon", "Project Bohol", "Project Siargao", "Project Palawan", "Project Vigan", "Project Apo", "Project Chocolate Hills", "Project Tubbataha", "Project Pinatubo", "Project Boracay", "Project Kawit", "Project Hundred Islands"];
const PRODUCTS = ["RM-200 Barcode Scanner", "RM-450 Thermal Printer", "SmartShelf Sensor Kit", "FleetTrack GPS Unit", "POS Terminal X3", "ColdChain Data Logger", "HandHeld Inventory Pad", "Warehouse Label Roll (100mm)", "Mobile Receipt Printer", "RFID Gate Antenna", "Dock Door Sensor", "Pallet Scale PS-2", "Packing Station Monitor", "Delivery Signature Pad", "Shelf Price Display", "Network Switch 24-port", "Backup Battery Pack", "Rugged Tablet T8"];
const FIRSTNAMES = ["Paolo", "Bea", "Carlo", "Trisha", "Miguel", "Andrea", "Joshua", "Camille", "Rafael", "Nicole", "Gabriel", "Patricia", "Enzo", "Bianca", "Marco", "Katrina", "Luis", "Denise"];
const LASTNAMES = ["Santos", "Reyes", "Mendoza", "Garcia", "Villanueva", "Ramos", "Navarro", "Castillo", "Fernandez", "Aquino", "Bautista", "Domingo", "Gonzales", "Torres", "Flores", "Lim", "Tan", "Dela Cruz"];

// ---------------------------------------------------------------- helpers

export function rngFor(seed: number) {
  let a = seed >>> 0;
  return () => { a = (a + 0x6d2b79f5) >>> 0; let t = a; t = Math.imul(t ^ (t >>> 15), t | 1); t ^= t + Math.imul(t ^ (t >>> 7), t | 61); return ((t ^ (t >>> 14)) >>> 0) / 4294967296; };
}
const DAYS = ["Sun", "Mon", "Tue", "Wed", "Thu", "Fri", "Sat"];
const MONTHS = ["Jan", "Feb", "Mar", "Apr", "May", "Jun", "Jul", "Aug", "Sep", "Oct", "Nov", "Dec"];
export const fmtDay = (d: Date) => `${DAYS[d.getDay()]}, ${d.getDate()} ${MONTHS[d.getMonth()]} ${d.getFullYear()}`;
const peso = (n: number) => `PHP ${Math.round(n).toLocaleString("en-US")}`;

export type Ctx = {
  r: Person; s: Person; i: number; t: number;
  rand: () => number; n: (min: number, max: number) => number; pick: <T>(a: readonly T[]) => T;
  site: string; site2: string; client: string; client2: string; vendor: string; project: string; product: string; product2: string;
  person: () => string; ref: (prefix: string) => string; day: (offset: number, hour?: number) => Date; quarter: string;
};

export function makeCtx(r: Person, s: Person, i: number, t: number): Ctx {
  const rand = rngFor(i * 1000 + t * 37 + 11);
  const n = (min: number, max: number) => Math.floor(min + rand() * (max - min + 1));
  const at = <T,>(a: readonly T[], k: number) => a[((k % a.length) + a.length) % a.length]!;
  return {
    r, s, i, t, rand, n, pick: (a) => a[Math.floor(rand() * a.length)]!,
    site: at(SITES, i + t), site2: at(SITES, i * 3 + t + 5), client: at(CLIENTS, i * 2 + t), client2: at(CLIENTS, i * 5 + t + 7),
    vendor: at(VENDORS, i + t * 2), project: at(PROJECTS, i + Math.floor(t / 3)), product: at(PRODUCTS, i + t), product2: at(PRODUCTS, i * 4 + t + 3),
    person: () => `${at(FIRSTNAMES, n(0, 99))} ${at(LASTNAMES, n(0, 99))}`,
    ref: (prefix) => `${prefix}-2027-${String(1000 + i * 97 + t * 13 + n(0, 9)).padStart(5, "0")}`,
    day: (offset, hour = 10) => { const d = new Date(); d.setDate(d.getDate() + offset); d.setHours(hour, 0, 0, 0); return d; },
    quarter: ["Q1", "Q2", "Q3", "Q4"][(i + t) % 4]!,
  };
}

const slug = (s: string) => s.toLowerCase().replace(/[^a-z0-9]+/g, "-").replace(/^-|-$/g, "");

// ---------------------------------------------------------------- topics

export type Topic = { from: Dept[]; make: (c: Ctx) => Draft };

export const TOPICS: Topic[] = [
  // 0 budget variance
  { from: ["Finance"], make: (c) => {
    const lines = ["Personnel", "Travel", "Software licenses", "Marketing", "Facilities", "Training"].map((k) => { const plan = c.n(80, 900) * 1000; return [k, plan, Math.round(plan * (0.82 + c.rand() * 0.36))]; });
    const over = lines.filter((l) => (l[2] as number) > (l[1] as number)).map((l) => l[0]).join(", ") || "none";
    return { subject: `${c.quarter} budget variance - ${c.site} office`, paragraphs: [
      `Attached is the ${c.quarter} budget versus actual for the ${c.site} office. Overall we are at ${Math.round(lines.reduce((a, l) => a + (l[2] as number), 0) / lines.reduce((a, l) => a + (l[1] as number), 0) * 100)}% of plan.`,
      `Lines running over plan: ${over}. Could you add a one-line explanation for each in column E and send it back by ${fmtDay(c.day(4))}?`,
      `The summary PDF is what goes to the leadership review, so please check the commentary on page 1 too.`,
    ], files: [xlsx(`${c.quarter}-budget-variance-${slug(c.site)}.xlsx`, "Variance", [["Line", "Plan (PHP)", "Actual (PHP)", "Variance (PHP)", "Comment"], ...lines.map((l) => [l[0]!, l[1]!, l[2]!, (l[2] as number) - (l[1] as number), ""])]),
      pdf(`${c.quarter}-budget-summary-${slug(c.site)}.pdf`, `${c.quarter} Budget Summary - ${c.site} Office`, ["# Highlights", ...lines.map((l) => `${l[0]}: plan ${peso(l[1] as number)}, actual ${peso(l[2] as number)}`), "", "# Commentary", `Spending is tracking close to plan. Items over plan: ${over}.`, "Owners to confirm explanations before the leadership review."])] };
  } },
  // 1 vendor invoice approval
  { from: ["Finance", "Procurement"], make: (c) => {
    const inv = c.ref("INV"), items = [[c.product, c.n(2, 12), c.n(3, 40) * 500], ["Installation and setup", 1, c.n(5, 25) * 1000], ["Delivery to " + c.site, 1, c.n(1, 6) * 750]] as [string, number, number][];
    const total = items.reduce((a, [, q, p]) => a + q * p, 0);
    return { subject: `Invoice ${inv} from ${c.vendor} needs your approval`, paragraphs: [
      `${c.vendor} sent invoice ${inv} for ${peso(total)} (VAT inclusive). It matches the goods received at ${c.site}, but it is above my approval limit.`,
      `Please approve or let me know if anything looks off. Payment terms are 30 days, so it is due on ${fmtDay(c.day(30))}.`,
    ], files: [pdf(`${inv}-${slug(c.vendor)}.pdf`, `${c.vendor} - Invoice ${inv}`, [`Bill to: Demo Company, ${c.site} branch`, `Invoice date: ${fmtDay(c.day(-2))}`, `Due date: ${fmtDay(c.day(30))}`, "", "# Items", ...items.map(([d, q, p]) => `${d}  x${q}  @ ${peso(p)}  = ${peso(q * p)}`), "", `Total due: ${peso(total)}`, "Bank: BPI, account 1234-5678-90 (Demo vendor account)"])] };
  } },
  // 2 purchase order
  { from: ["Procurement"], make: (c) => {
    const po = c.ref("PO"), rows = [c.product, c.product2, "Office paper A4 (ream)", "Ink cartridges (black)"].map((p) => [p, c.n(1, 30), c.n(2, 60) * 100]);
    return { subject: `Purchase order ${po} - supplies for ${c.site}`, paragraphs: [
      `I have prepared purchase order ${po} with ${c.vendor} for the ${c.site} team. The item list is in the CSV and the signed PO is in the PDF.`,
      `Could you confirm the quantities before I release it? The vendor can deliver on ${fmtDay(c.day(6))} if we confirm by tomorrow noon.`,
    ], files: [pdf(`${po}.pdf`, `Purchase Order ${po}`, [`Vendor: ${c.vendor}`, `Ship to: Demo Company, ${c.site}`, `Requested by: ${c.r.name}`, "", "# Lines", ...rows.map((r) => `${r[0]}  qty ${r[1]}  unit ${peso(r[2] as number)}`), "", "Approved by: Procurement"]),
      csv(`${po}-items.csv`, [["Item", "Quantity", "Unit price (PHP)", "Line total (PHP)"], ...rows.map((r) => [r[0]!, r[1]!, r[2]!, (r[1] as number) * (r[2] as number)])])] };
  } },
  // 3 sales pipeline
  { from: ["Sales"], make: (c) => {
    const stages = ["Lead", "Qualified", "Proposal", "Negotiation", "Closed won"];
    const deals = Array.from({ length: 8 }, (_, k) => [k % 2 ? c.client : c.client2, c.pick(stages), c.n(5, 120) * 10_000, `${c.n(10, 90)}%`]);
    const byStage = stages.map((st) => deals.filter((d) => d[1] === st).reduce((a, d) => a + (d[2] as number), 0) / 10_000);
    return { subject: `Weekly pipeline - ${c.site} territory (${fmtDay(c.day(0))})`, paragraphs: [
      `Here is this week's pipeline for the ${c.site} territory. The biggest move is ${c.client}, now in ${deals[1]![1]}.`,
      `The chart shows value by stage (Lead to Closed won, in units of PHP 10,000). Let's go through the Negotiation deals in our 1:1 on ${fmtDay(c.day(2))}.`,
    ], files: [xlsx(`pipeline-${slug(c.site)}.xlsx`, "Pipeline", [["Account", "Stage", "Value (PHP)", "Probability"], ...deals]), barChart(`pipeline-by-stage-${slug(c.site)}.png`, byStage, [16, 185, 129])] };
  } },
  // 4 proposal review
  { from: ["Sales", "Management"], make: (c) => ({ subject: `Draft proposal for ${c.client} - please review`, paragraphs: [
    `The first draft of our proposal for ${c.client} is attached. They are looking to roll out ${c.product} across ${c.n(3, 25)} branches starting with ${c.site}.`,
    `Can you check the pricing section and the implementation timeline? I need comments by ${fmtDay(c.day(3))} so we can send it on ${fmtDay(c.day(5))}.`,
  ], files: [docx(`proposal-${slug(c.client)}.docx`, `Proposal for ${c.client}`, ["# Background", `${c.client} wants to modernize store operations, starting with the ${c.site} branch.`, "# Our solution", `- ${c.product} for every branch`, `- ${c.product2} for the central warehouse`, "- Onboarding and training for store staff", "# Pricing", `One-time setup: ${peso(c.n(50, 400) * 1000)}`, `Monthly service: ${peso(c.n(10, 90) * 1000)}`, "# Timeline", `Pilot at ${c.site}: 6 weeks. Full rollout: 4 months.`])] }) },
  // 5 campaign brief
  { from: ["Marketing"], make: (c) => {
    const split = [c.n(10, 40), c.n(10, 40), c.n(5, 30), c.n(5, 20), c.n(5, 15)];
    return { subject: `Campaign brief: ${c.product} launch in ${c.site}`, paragraphs: [
      `Sharing the brief for the ${c.product} launch campaign in ${c.site}. The goal is ${c.n(150, 900)} qualified leads in six weeks.`,
      `The chart shows the proposed budget split across Facebook, Google Search, LinkedIn, events and email. Total budget is ${peso(c.n(150, 600) * 1000)}.`,
      `Please send feedback on the target audience and key messages by ${fmtDay(c.day(4))}.`,
    ], files: [docx(`campaign-brief-${slug(c.product)}-${slug(c.site)}.docx`, `Campaign Brief - ${c.product} (${c.site})`, ["# Objective", `Generate ${c.n(150, 900)} qualified leads for ${c.product}.`, "# Audience", "- Operations managers of mid-size retailers", "- Warehouse and logistics heads", "# Key messages", "- Faster stock counts with fewer errors", "- Works with existing systems", "# Channels", "- Facebook, Google Search, LinkedIn, events, email"]), barChart(`budget-split-${slug(c.site)}.png`, split, [234, 88, 12])] };
  } },
  // 6 social performance
  { from: ["Marketing"], make: (c) => {
    const weeks = Array.from({ length: 8 }, (_, k) => [`Week ${k + 1}`, c.n(5, 60) * 100, c.n(1, 9) * 100, `${(1 + c.rand() * 5).toFixed(1)}%`]);
    return { subject: `Social media results - last 8 weeks (${c.site} page)`, paragraphs: [
      `Here are the numbers for the ${c.site} page over the last 8 weeks: reach, engagements and engagement rate per week.`,
      `The best week was driven by the ${c.client} customer story. I'd like to do two more stories like it next month. Any accounts you can suggest?`,
    ], files: [csv(`social-results-${slug(c.site)}.csv`, [["Week", "Reach", "Engagements", "Engagement rate"], ...weeks]), barChart(`social-reach-${slug(c.site)}.png`, weeks.map((w) => w[1] as number), [168, 85, 247])] };
  } },
  // 7 onboarding
  { from: ["HR"], make: (c) => {
    const hire = c.person(), start = c.day(c.n(5, 12), 9);
    return { subject: `Onboarding: ${hire} joins your team on ${fmtDay(start)}`, paragraphs: [
      `${hire} starts on ${fmtDay(start)} as part of your team in ${c.site}. The onboarding checklist is attached; items marked "Manager" are yours.`,
      `I've also attached the orientation session for the calendar. Please make sure a laptop request is filed with IT at least three days before the start date.`,
    ], files: [docx(`onboarding-${slug(hire)}.docx`, `Onboarding Checklist - ${hire}`, ["# Before day one (Manager)", "- File the laptop and accounts request with IT", "- Assign a buddy for the first month", "# Day one (HR)", "- Company orientation, 9:00 to 11:00", "- Sign employment documents", "# First week (Manager)", "- Introduce to the team and key contacts", "- Agree on 30-60-90 day goals"]),
      ics(`orientation-${slug(hire)}.ics`, { uid: `orientation-${c.i}-${c.t}@demo.test`, title: `New hire orientation - ${hire}`, start, minutes: 120, location: `${c.site} office, Training Room 2`, description: "Company orientation for new hires." })] };
  } },
  // 8 leave schedule
  { from: ["HR"], make: (c) => {
    const people = Array.from({ length: 7 }, () => c.person());
    return { subject: `Holiday leave schedule - ${c.site} team, please confirm`, paragraphs: [
      `Attached is the draft holiday leave schedule for the ${c.site} team. We need at least two people on duty each working day.`,
      `Please check the dates for your direct reports and confirm by ${fmtDay(c.day(5))}. Requests after that will be handled first come, first served.`,
    ], files: [xlsx(`leave-schedule-${slug(c.site)}.xlsx`, "Leave", [["Name", "Leave starts", "Leave ends", "Days", "Status"], ...people.map((p) => { const s = c.day(c.n(15, 40)); const d = c.n(2, 7); const e = new Date(s); e.setDate(e.getDate() + d); return [p, fmtDay(s), fmtDay(e), d, c.pick(["Pending", "Approved", "Pending"])]; })])] };
  } },
  // 9 performance review
  { from: ["HR", "Management"], make: (c) => ({ subject: `Mid-year performance reviews - ${c.site} timeline and guide`, paragraphs: [
    `Mid-year reviews for ${c.site} open on ${fmtDay(c.day(7))}. Self-assessments are due one week later and manager reviews the week after.`,
    `The guide explains the rating scale and how to write useful comments. I've also attached the calibration session for managers.`,
  ], files: [pdf(`performance-review-guide-${slug(c.site)}.pdf`, `Mid-Year Review Guide - ${c.site}`, ["# Timeline", `Reviews open: ${fmtDay(c.day(7))}`, `Self-assessment due: ${fmtDay(c.day(14))}`, `Manager review due: ${fmtDay(c.day(21))}`, "", "# Rating scale", "5 - Far exceeds expectations", "4 - Exceeds expectations", "3 - Meets expectations", "2 - Partly meets expectations", "1 - Does not meet expectations", "", "# Writing good comments", "Be specific, give examples, and agree on next steps."]),
    ics(`calibration-${slug(c.site)}.ics`, { uid: `calibration-${c.i}-${c.t}@demo.test`, title: `Review calibration - ${c.site} managers`, start: c.day(22, 14), minutes: 90, location: "Conference Room A / video call", description: "Calibration of mid-year ratings." })] }) },
  // 10 training invite
  { from: ["HR", "IT"], make: (c) => {
    const topic = c.pick(["Data privacy essentials", "Excel for reporting", "Customer service excellence", "Safe handling in the warehouse", "Presentation skills", "Time management"]);
    return { subject: `Training invitation: ${topic} (${c.site})`, paragraphs: [
      `You're invited to "${topic}" on ${fmtDay(c.day(9, 13))}, 1:00 to 4:00 PM at the ${c.site} office. The agenda is attached.`,
      `Please add the calendar file and reply if you can't make it so we can offer your seat to someone else.`,
    ], files: [pdf(`training-agenda-${slug(topic)}.pdf`, `${topic} - Agenda`, ["1:00  Welcome and goals", "1:20  Core concepts", "2:15  Break", "2:30  Hands-on exercises", "3:30  Q&A and wrap-up", "", `Facilitator: ${c.person()}`, `Venue: ${c.site} office, Training Room 1`]),
      ics(`training-${slug(topic)}.ics`, { uid: `training-${c.i}-${c.t}@demo.test`, title: topic, start: c.day(9, 13), minutes: 180, location: `${c.site} office, Training Room 1`, description: "Internal training session." })] };
  } },
  // 11 maintenance notice
  { from: ["IT"], make: (c) => {
    const sys = c.pick(["email and calendar", "the ERP system", "the file server", "the VPN", "the warehouse scanners", "the HR portal"]);
    return { subject: `Planned maintenance: ${sys} in ${c.site} on ${fmtDay(c.day(3, 22))}`, paragraphs: [
      `We will update ${sys} on ${fmtDay(c.day(3, 22))} from 10:00 PM to 2:00 AM. It will be unavailable during that window for users in ${c.site} and ${c.site2}.`,
      `Please save your work and sign out before 10:00 PM. The attached checklist lists what to do before and after the update.`,
    ], files: [pdf(`maintenance-notice-${slug(sys)}.pdf`, `Maintenance Notice - ${sys}`, [`Window: ${fmtDay(c.day(3, 22))}, 10:00 PM to 2:00 AM`, `Affected sites: ${c.site}, ${c.site2}`, `Change reference: ${c.ref("CHG")}`, "", "# What changes", "Security updates and performance improvements.", "# Contact", "IT Service Desk, local 2100"]),
      text(`maintenance-checklist.txt`, `Before the update\n- Save open documents\n- Sign out of ${sys}\n- Leave your computer on and connected\n\nAfter the update\n- Restart your computer\n- Sign in again and check you can open ${sys}\n- Report problems to the IT Service Desk (local 2100)\n`)] };
  } },
  // 12 asset audit
  { from: ["IT"], make: (c) => {
    const rows = Array.from({ length: 10 }, (_, k) => [`DC-${slug(c.site).slice(0, 3).toUpperCase()}-${String(100 + c.i * 10 + k)}`, c.pick(["Laptop", "Desktop", "Monitor", "Tablet", "Printer"]), c.person(), c.pick(["In use", "In use", "Spare", "For repair"]), fmtDay(c.day(-c.n(30, 700)))]);
    return { subject: `Asset audit for ${c.site} - please verify your team's equipment`, paragraphs: [
      `As part of the yearly asset audit, attached is the list of equipment registered to the ${c.site} team.`,
      `Please mark anything missing or assigned to the wrong person and send it back by ${fmtDay(c.day(6))}. Items marked "For repair" will be collected next week.`,
    ], files: [csv(`asset-audit-${slug(c.site)}.csv`, [["Asset tag", "Type", "Assigned to", "Status", "Date issued"], ...rows])] };
  } },
  // 13 phishing test
  { from: ["IT"], make: (c) => {
    const depts = [c.n(2, 30), c.n(2, 30), c.n(2, 30), c.n(2, 30), c.n(2, 30), c.n(2, 30)];
    return { subject: `Phishing simulation results - ${c.quarter}, ${c.site} office`, paragraphs: [
      `Last week's phishing simulation is done. Company-wide, ${c.n(6, 18)}% of people clicked the link and ${c.n(30, 70)}% reported it. The chart shows click rate by department.`,
      `The report has tips you can share with your team. People who clicked will get a short refresher course automatically.`,
    ], files: [pdf(`phishing-simulation-${c.quarter.toLowerCase()}.pdf`, `Phishing Simulation Results - ${c.quarter}`, ["# What we sent", `A fake delivery notice from "${c.vendor}" asking to confirm an address.`, "# How to spot it", "- The sender address did not match the company", "- The link pointed to an unknown website", "- It created urgency", "# What to do", "Use the Report button. Never enter your password from an email link."]), barChart(`phishing-click-rate.png`, depts, [220, 38, 38])] };
  } },
  // 14 customer escalation
  { from: ["Support", "Sales"], make: (c) => {
    const ticket = c.ref("TKT");
    return { subject: `Escalation: ${c.client} - ticket ${ticket}`, priority: "high", paragraphs: [
      `${c.client} escalated ticket ${ticket}: their ${c.product} units at the ${c.site} branch stopped syncing ${c.n(2, 5)} days ago and their stock counts are off.`,
      `Case notes are attached. We've tried a reset and a firmware update. Could you join a call with their operations head on ${fmtDay(c.day(1, 15))} at 3:00 PM?`,
    ], files: [pdf(`case-notes-${ticket}.pdf`, `Case Notes - ${ticket} (${c.client})`, [`Customer: ${c.client}`, `Site: ${c.site}`, `Product: ${c.product}`, `Opened: ${fmtDay(c.day(-c.n(2, 5)))}`, "", "# Timeline", "Day 1 - Customer reports units not syncing", "Day 1 - Remote reset, no change", "Day 2 - Firmware update applied to 2 units", "Day 3 - Customer escalates to account manager", "", "# Next steps", "Joint call with customer operations head; on-site visit if needed."])] };
  } },
  // 15 SLA report
  { from: ["Support"], make: (c) => {
    const rows = ["Critical", "High", "Normal", "Low"].map((p) => [p, c.n(3, 60), `${c.n(80, 99)}%`, `${(c.rand() * 8 + 0.5).toFixed(1)} h`]);
    return { subject: `Support SLA report - ${MONTHS[c.day(-30).getMonth()]} (${c.site} desk)`, paragraphs: [
      `The monthly SLA report for the ${c.site} support desk is attached. We met the target for ${rows.filter((r) => parseInt(r[2] as string) >= 90).length} of 4 priority levels.`,
      `The chart shows tickets per day for the last two weeks. The spike lines up with the ${c.product} release.`,
    ], files: [csv(`sla-report-${slug(c.site)}.csv`, [["Priority", "Tickets", "Within SLA", "Average first response"], ...rows]), barChart(`tickets-per-day-${slug(c.site)}.png`, Array.from({ length: 14 }, () => c.n(5, 40)), [14, 165, 233])] };
  } },
  // 16 shipment delay
  { from: ["Logistics"], make: (c) => {
    const rows = Array.from({ length: 6 }, () => [c.ref("SHP"), c.pick([c.client, c.client2]), c.pick([c.product, c.product2]), c.n(5, 200), fmtDay(c.day(c.n(-2, 1))), fmtDay(c.day(c.n(2, 6))), c.pick(["Port congestion", "Typhoon advisory", "Customs inspection", "Truck shortage"])]);
    return { subject: `Shipment delays to ${c.site} - updated ETAs`, paragraphs: [
      `${rows.length} shipments going to ${c.site} are delayed. The tracker has the original and new ETAs and the reason for each.`,
      `Please let affected customers know, especially ${c.client}. I'll send another update once the trucks leave the hub.`,
    ], files: [csv(`shipment-delays-${slug(c.site)}.csv`, [["Shipment", "Customer", "Item", "Quantity", "Original ETA", "New ETA", "Reason"], ...rows])] };
  } },
  // 17 stock count
  { from: ["Logistics"], make: (c) => {
    const rows = [c.product, c.product2, ...PRODUCTS.slice((c.i + c.t) % 10, (c.i + c.t) % 10 + 6)].map((p) => { const sys = c.n(20, 500); return [p, sys, sys - c.n(-5, 12), `Bin ${String.fromCharCode(65 + c.n(0, 5))}-${c.n(1, 40)}`]; });
    return { subject: `Cycle count results - ${c.site} warehouse`, paragraphs: [
      `This week's cycle count at the ${c.site} warehouse is done. ${rows.filter((r) => r[1] !== r[2]).length} of ${rows.length} items differ from the system count.`,
      `Could Finance approve the adjustments in the attached sheet? We'll do a second count on the biggest differences before posting.`,
    ], files: [xlsx(`cycle-count-${slug(c.site)}.xlsx`, "Count", [["Item", "System quantity", "Counted", "Location", "Difference"], ...rows.map((r) => [r[0]!, r[1]!, r[2]!, r[3]!, (r[2] as number) - (r[1] as number)])])] };
  } },
  // 18 route plan
  { from: ["Logistics"], make: (c) => {
    const stops = Array.from({ length: 7 }, (_, k) => [k + 1, c.pick(CLIENTS), `${c.n(1, 300)} ${c.pick(["Rizal St.", "Mabini Ave.", "Luna St.", "Bonifacio Ave.", "Osmena Blvd.", "Magsaysay Ave."])}, ${c.site}`, `${8 + k}:00`, c.n(1, 40)]);
    return { subject: `Delivery route plan - ${c.site}, ${fmtDay(c.day(1))}`, paragraphs: [
      `Here is tomorrow's delivery route for ${c.site}: ${stops.length} stops, about ${c.n(40, 160)} km. Truck ${c.ref("TRK")} with driver ${c.person()}.`,
      `If any customer needs a different time window, tell me before 5:00 PM today so we can resequence.`,
    ], files: [csv(`route-${slug(c.site)}.csv`, [["Stop", "Customer", "Address", "Window", "Boxes"], ...stops]),
      pdf(`route-sheet-${slug(c.site)}.pdf`, `Route Sheet - ${c.site}`, stops.map((s) => `${s[0]}. ${s[3]}  ${s[1]} - ${s[2]} (${s[4]} boxes)`))] };
  } },
  // 19 release notes
  { from: ["Engineering"], make: (c) => {
    const v = `${c.n(2, 4)}.${c.n(0, 12)}.${c.n(0, 9)}`;
    return { subject: `Release ${v} of the ${c.project} app is live`, paragraphs: [
      `Version ${v} of the ${c.project} app went live this morning. The release notes are attached in both Markdown and PDF.`,
      `Highlights: faster sync for ${c.product}, a new export button on the reports page, and ${c.n(4, 15)} bug fixes. Please share with the ${c.site} users.`,
    ], files: [text(`release-notes-${v}.md`, `# ${c.project} ${v}\n\n## New\n- Faster background sync for ${c.product}\n- Export button on the reports page\n\n## Fixed\n- Totals rounding on the daily summary\n- Login loop after password change\n- Missing branch name on printed receipts\n\n## Known issues\n- Large exports (over 50,000 rows) can take a minute\n`),
      pdf(`release-notes-${v}.pdf`, `${c.project} - Release ${v}`, ["# New", `- Faster background sync for ${c.product}`, "- Export button on the reports page", "# Fixed", "- Totals rounding on the daily summary", "- Login loop after password change", "- Missing branch name on printed receipts"])] };
  } },
  // 20 bug triage
  { from: ["Engineering", "Support"], make: (c) => {
    const bugs = Array.from({ length: 9 }, () => [c.ref("BUG"), c.pick(["Sync stalls on weak signal", "Report export times out", "Wrong currency format on invoice", "Duplicate notifications", "Scanner beeps twice", "Search ignores branch filter", "Date picker off by one day", "Slow login on tablets"]), c.pick(["P1", "P2", "P2", "P3"]), c.pick(["Open", "In progress", "Open"]), c.person()]);
    return { subject: `Bug triage for ${c.project} - ${fmtDay(c.day(1))}`, paragraphs: [
      `Ahead of tomorrow's triage, here are the open bugs for ${c.project}. ${bugs.filter((b) => b[2] === "P1").length} are P1.`,
      `Please add any customer impact you know of in the notes column, especially for ${c.client}.`,
    ], files: [csv(`bug-triage-${slug(c.project)}.csv`, [["ID", "Title", "Priority", "Status", "Owner", "Notes"], ...bugs.map((b) => [...b, ""])])] };
  } },
  // 21 project status
  { from: ["Management", "Engineering"], make: (c) => {
    const pct = c.n(35, 90);
    return { subject: `${c.project} status update - ${pct}% complete`, paragraphs: [
      `${c.project} is ${pct}% complete and ${c.pick(["on track", "slightly behind", "on track", "ahead of plan"])}. The status report has milestones, risks and decisions needed.`,
      `The chart is the remaining work per week. The main risk is the ${c.vendor} delivery for ${c.site}. Can we discuss it at the steering meeting on ${fmtDay(c.day(2))}?`,
    ], files: [pdf(`${slug(c.project)}-status.pdf`, `${c.project} - Status Report`, [`Overall: ${pct}% complete`, `Sponsor: ${c.s.name}`, "", "# Milestones", `Design sign-off - done`, `Pilot at ${c.site} - ${pct > 60 ? "done" : "in progress"}`, `Rollout to ${c.site2} - planned`, "", "# Risks", `${c.vendor} delivery lead time (medium)`, "Staff availability during peak season (low)", "", "# Decisions needed", "Approve change request for extra training days"]),
      barChart(`${slug(c.project)}-burndown.png`, Array.from({ length: 10 }, (_, k) => Math.max(5, 100 - k * c.n(6, 11))), [79, 70, 229])] };
  } },
  // 22 leadership meeting agenda
  { from: ["Management"], make: (c) => {
    const when = c.day(c.n(3, 9), 9);
    return { subject: `Agenda: leadership meeting ${fmtDay(when)} (${c.site})`, paragraphs: [
      `The leadership meeting is on ${fmtDay(when)} at 9:00 AM in ${c.site}. The agenda is attached; your slot is item 3.`,
      `Please send me your slides the day before so I can put the pack together.`,
    ], files: [docx(`leadership-agenda-${slug(c.site)}.docx`, `Leadership Meeting - ${fmtDay(when)}`, ["# Agenda", "1. Business review and KPIs (30 min)", `2. ${c.project} update (20 min)`, `3. ${c.r.dept} priorities - ${c.r.name} (20 min)`, `4. ${c.client} account plan (15 min)`, "5. Hiring plan (15 min)", "6. Any other business", "# Pre-reads", "Monthly KPI dashboard (sent separately)"]),
      ics(`leadership-meeting.ics`, { uid: `leadership-${c.i}-${c.t}@demo.test`, title: `Leadership meeting (${c.site})`, start: when, minutes: 120, location: `${c.site} office, Board Room`, description: "Monthly leadership meeting." })] };
  } },
  // 23 expense reimbursement
  { from: ["Finance"], make: (c) => {
    const items = [["Airfare", c.n(3, 12) * 1000], ["Hotel (2 nights)", c.n(4, 10) * 1000], ["Meals", c.n(8, 30) * 100], ["Taxi and Grab", c.n(5, 25) * 100]] as [string, number][];
    const total = items.reduce((a, [, v]) => a + v, 0), ref = c.ref("EXP");
    return { subject: `Expense report ${ref} - ${c.site} trip, one receipt missing`, paragraphs: [
      `Your expense report ${ref} for the ${c.site} trip comes to ${peso(total)}. Everything checks out except the hotel receipt, which is missing.`,
      `Please upload it to the expense system or reply with a photo. Reports complete by ${fmtDay(c.day(5))} are paid in this payroll.`,
    ], files: [csv(`${ref}.csv`, [["Item", "Amount (PHP)", "Receipt"], ...items.map(([k, v]) => [k, v, k.startsWith("Hotel") ? "Missing" : "Attached"]), ["Total", total, ""]]),
      pdf(`${ref}-summary.pdf`, `Expense Report ${ref}`, [`Employee: ${c.r.name}`, `Trip: ${c.site}, ${fmtDay(c.day(-12))} to ${fmtDay(c.day(-10))}`, "", ...items.map(([k, v]) => `${k}: ${peso(v)}`), "", `Total: ${peso(total)}`, "Status: waiting for hotel receipt"])] };
  } },
  // 24 contract renewal
  { from: ["Procurement", "Management"], make: (c) => {
    const end = c.day(c.n(20, 60));
    return { subject: `Contract renewal: ${c.vendor} (expires ${fmtDay(end)})`, paragraphs: [
      `Our contract with ${c.vendor} expires on ${fmtDay(end)}. They've proposed a ${c.n(3, 9)}% increase for the renewal.`,
      `I've summarized the terms and our options in the attached document. I'd recommend renewing for one year while we get a second quote. Do you agree?`,
    ], files: [docx(`contract-renewal-${slug(c.vendor)}.docx`, `Contract Renewal - ${c.vendor}`, ["# Current contract", `Service: ${c.pick(["Office supplies", "IT equipment", "Facilities", "Courier", "Internet"])} for ${c.site} and ${c.site2}`, `Expiry: ${fmtDay(end)}`, `Annual value: ${peso(c.n(300, 3000) * 1000)}`, "# Vendor proposal", `- Price increase of ${c.n(3, 9)}%`, "- Same service levels", "# Options", "- Renew for 1 year and run a tender", "- Renew for 3 years with a price cap", "- Switch vendor (needs 60 days' notice)", "# Recommendation", "Renew for 1 year and get a second quote."])] };
  } },
  // 25 site visit report
  { from: ["Management", "Logistics", "Sales"], make: (c) => ({ subject: `Site visit report - ${c.client}, ${c.site}`, paragraphs: [
    `I visited ${c.client} in ${c.site} yesterday. Overall the relationship is good, but they raised two issues about delivery times and training.`,
    `Report attached, with the scores from their team on the chart (delivery, quality, support, pricing, training). Next visit is planned for ${fmtDay(c.day(30))}.`,
  ], files: [docx(`site-visit-${slug(c.client)}.docx`, `Site Visit Report - ${c.client} (${c.site})`, ["# Attendees", `${c.s.name}, ${c.person()} (${c.client}), ${c.person()} (${c.client})`, "# What went well", `- ${c.product} is used daily in all branches`, "- Support response times improved", "# Issues raised", "- Deliveries to outer branches arrive late", "- New staff need refresher training", "# Actions", `- Logistics to review the ${c.site} route`, "- Support to run a training session next month"]),
    barChart(`satisfaction-${slug(c.client)}.png`, [c.n(3, 5), c.n(3, 5), c.n(2, 5), c.n(2, 5), c.n(2, 4)].map((v) => v * 20), [234, 179, 8])] }) },
  // 26 policy update
  { from: ["HR", "Management"], make: (c) => {
    const policy = c.pick(["Hybrid work policy", "Travel and expense policy", "Data privacy policy", "Overtime policy", "Equipment use policy", "Code of conduct"]);
    return { subject: `Updated ${policy.toLowerCase()} for ${c.site} - effective ${fmtDay(c.day(14))}`, paragraphs: [
      `The ${policy.toLowerCase()} has been updated and takes effect on ${fmtDay(c.day(14))}. The changes are listed on page 1 of the attached PDF.`,
      `Please read it and acknowledge in the HR portal by ${fmtDay(c.day(10))}. Managers in ${c.site}, please walk your teams through the changes.`,
    ], files: [pdf(`${slug(policy)}-v${c.n(2, 5)}.pdf`, `${policy} (updated)`, [`Effective: ${fmtDay(c.day(14))}`, `Owner: ${c.s.dept}`, "", "# What changed", "- Clearer approval steps", "- Updated limits and examples", "- New section on exceptions", "", "# Who it applies to", "All employees and contractors of Demo Company.", "", "# Questions", "Contact your HR business partner."])] };
  } },
  // 27 customer survey
  { from: ["Marketing", "Support"], make: (c) => {
    const scores = Array.from({ length: 10 }, () => c.n(1, 60));
    return { subject: `Customer survey results - ${c.site} customers (n=${c.n(80, 400)})`, paragraphs: [
      `Results from this month's customer survey in ${c.site} are in. NPS is ${c.n(18, 62)}, up ${c.n(1, 9)} points from last time.`,
      `The chart shows how many people gave each score from 1 to 10. Comments mention ${c.product} and delivery times the most; the raw answers are in the CSV.`,
    ], files: [csv(`survey-${slug(c.site)}.csv`, [["Respondent", "Score (1-10)", "Comment"], ...Array.from({ length: 12 }, (_, k) => [`R${String(k + 1).padStart(3, "0")}`, c.n(5, 10), c.pick(["Fast delivery", "Easy to use", "Support was helpful", "Price is a bit high", "Would like more training", "Great product"])])]),
      barChart(`survey-scores-${slug(c.site)}.png`, scores, [5, 150, 105])] };
  } },
  // 28 payroll cutoff
  { from: ["Finance", "HR"], make: (c) => {
    const cutoff = c.day(c.n(2, 6), 17);
    return { subject: `Payroll cutoff ${fmtDay(cutoff)} - ${c.site} overtime and adjustments`, paragraphs: [
      `Reminder: payroll cutoff is ${fmtDay(cutoff)} at 5:00 PM. Overtime, night differential and adjustments for the ${c.site} team must be approved by then.`,
      `I've attached the timeline and a sheet with the items still waiting for your approval.`,
    ], files: [pdf(`payroll-timeline.pdf`, `Payroll Timeline - ${MONTHS[cutoff.getMonth()]} ${cutoff.getFullYear()}`, [`Cutoff: ${fmtDay(cutoff)}, 5:00 PM`, `Approval deadline: ${fmtDay(cutoff)}`, `Payroll run: ${fmtDay(new Date(cutoff.getTime() + 3 * 86_400_000))}`, `Pay date: ${fmtDay(new Date(cutoff.getTime() + 7 * 86_400_000))}`]),
      xlsx(`pending-approvals-${slug(c.site)}.xlsx`, "Pending", [["Employee", "Type", "Hours", "Amount (PHP)", "Approve?"], ...Array.from({ length: 6 }, () => [c.person(), c.pick(["Overtime", "Night differential", "Holiday pay", "Adjustment"]), c.n(2, 16), c.n(5, 60) * 100, ""])])] };
  } },
  // 29 office move
  { from: ["Management", "Logistics", "IT"], make: (c) => {
    const move = c.day(c.n(14, 30), 8);
    return { subject: `Office move: ${c.site} team moves to Floor ${c.n(3, 21)} on ${fmtDay(move)}`, paragraphs: [
      `The ${c.site} team moves to the new floor on ${fmtDay(move)}. Movers arrive at 8:00 AM; please pack your desk the day before using the labeled boxes.`,
      `The attached sheet lists the new seat numbers. IT will set up computers and phones over the weekend.`,
    ], files: [pdf(`office-move-${slug(c.site)}.pdf`, `Office Move - ${c.site}`, [`Move date: ${fmtDay(move)}`, "", "# Before the move", "- Pack personal items and documents", "- Label boxes with your name and new seat", "- Unplug and label your equipment", "# On the day", "- Movers arrive 8:00 AM", "- IT sets up computers and phones", "# After the move", "- Report missing items to Facilities"]),
      ics(`office-move-${slug(c.site)}.ics`, { uid: `move-${c.i}-${c.t}@demo.test`, title: `Office move - ${c.site}`, start: move, minutes: 480, location: `${c.site} office`, description: "Team office move." })] };
  } },
];
