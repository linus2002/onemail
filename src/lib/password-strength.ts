/**
 * Rough password strength for the meter shown while choosing a password. It is a guide, not
 * a rule: the organization's password policy is still enforced by the server. Scores 0–4 from
 * an entropy estimate, with penalties for common passwords, repeats, sequences and the
 * person's own name or address.
 */
const COMMON = new Set([
  "password", "passw0rd", "123456", "12345678", "123456789", "1234567890", "qwerty", "qwertyuiop", "abc123", "111111", "letmein",
  "welcome", "admin", "iloveyou", "monkey", "dragon", "football", "baseball", "sunshine", "princess", "trustno1", "master",
  "login", "starwars", "whatever", "shadow", "superman", "michael", "password1", "qwerty123", "changeme", "secret", "summer",
  "winter", "spring", "autumn", "relaymail", "bishnoi", "zohomail",
]);

export type Strength = { score: 0 | 1 | 2 | 3 | 4; label: string; hints: string[] };
const LABELS = ["Very weak", "Weak", "Fair", "Strong", "Very strong"] as const;

export function passwordStrength(pw: string, personal: string[] = []): Strength {
  const hints: string[] = [];
  if (!pw) return { score: 0, label: LABELS[0], hints: [] };
  let pool = 0;
  if (/[a-z]/.test(pw)) pool += 26;
  if (/[A-Z]/.test(pw)) pool += 26;
  if (/\d/.test(pw)) pool += 10;
  if (/[^A-Za-z0-9]/.test(pw)) pool += 33;
  const unique = new Set(pw).size;
  // Characters beyond the distinct ones add less: "aaaaaaaaaaaa" isn't long in any useful sense.
  let bits = Math.log2(Math.max(pool, 2)) * (unique + Math.max(0, pw.length - unique) * 0.3);
  const lower = pw.toLowerCase();
  const bare = lower.replace(/[^a-z0-9]/g, "").replace(/\d+$/, "");
  if (COMMON.has(lower) || COMMON.has(bare)) { bits = Math.min(bits, 10); hints.push("This is a very common password."); }
  if (/(.)\1{2,}/.test(pw)) { bits -= 8; hints.push("Avoid repeating the same character."); }
  if (/(?:abc|bcd|cde|def|123|234|345|456|567|678|789|qwe|wer|ert|asd|sdf|zxc)/i.test(pw)) { bits -= 6; hints.push("Avoid sequences like abc or 123."); }
  for (const p of personal.map((x) => x.toLowerCase()).filter((x) => x.length >= 3)) {
    if (lower.includes(p)) { bits -= 15; hints.push("Don't use your name or email address."); break; }
  }
  if (pw.length < 12) hints.push("Longer is stronger: try 12 or more characters, or a few unrelated words.");
  else if (pool <= 36 && bits < 60) hints.push("Mix in capitals, digits or symbols, or add another word.");
  const score = (bits < 28 ? 0 : bits < 40 ? 1 : bits < 55 ? 2 : bits < 75 ? 3 : 4) as Strength["score"];
  return { score, label: LABELS[score], hints: [...new Set(hints)].slice(0, 2) };
}
