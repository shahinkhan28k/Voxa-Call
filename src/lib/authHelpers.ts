export const INTERNAL_PHONE_AUTH_DOMAIN = 'voxa.phone';

export const COUNTRY_CODES = [
  { code: '+880', label: 'BD (+880)' },
  { code: '+91', label: 'IN (+91)' },
  { code: '+1', label: 'US / CA (+1)' },
  { code: '+44', label: 'UK (+44)' },
  { code: '+966', label: 'SA (+966)' },
  { code: '+971', label: 'AE (+971)' },
  { code: '+60', label: 'MY (+60)' },
  { code: '+65', label: 'SG (+65)' },
  { code: '+61', label: 'AU (+61)' },
  { code: '+49', label: 'DE (+49)' },
] as const;

export interface ResolvedAuthIdentifier {
  kind: 'email' | 'phone';
  authEmail: string;
  displayEmail: string;
  phoneNumber: string;
}

export function isInternalPhoneAuthEmail(email?: string | null): boolean {
  return Boolean(email && /^phone\.[0-9]{7,15}@voxa\.phone$/i.test(email.trim()));
}

export function extractPhoneFromInternalEmail(email?: string | null): string {
  if (!email) return '';
  const match = email.trim().match(/^phone\.([0-9]{7,15})@voxa\.phone$/i);
  return match ? `+${match[1]}` : '';
}

export function looksLikePhoneInput(raw: string): boolean {
  const trimmed = raw.trim();
  if (!trimmed || trimmed.includes('@')) return false;
  return /^[+0-9\s\-()]+$/.test(trimmed) && trimmed.replace(/[^0-9]/g, '').length >= 3;
}

export function resolveAuthIdentifier(
  raw: string,
  countryCode: string = '+880'
): { ok: true; value: ResolvedAuthIdentifier } | { ok: false; error: string } {
  const trimmed = raw.trim();
  if (!trimmed) {
    return { ok: false, error: 'অনুগ্রহ করে আপনার জিমেইল অথবা মোবাইল নাম্বার লিখুন।' };
  }

  if (trimmed.includes('@')) {
    const email = trimmed.toLowerCase();
    if (!/^[^\s@]+@[^\s@]+\.[^\s@]{2,}$/.test(email) || email.length > 160) {
      return { ok: false, error: 'সঠিক জিমেইল / ইমেইল ঠিকানা লিখুন।' };
    }
    if (isInternalPhoneAuthEmail(email)) {
      return { ok: false, error: 'বৈধ ইমেইল ঠিকানা ব্যবহার করুন।' };
    }
    return {
      ok: true,
      value: {
        kind: 'email',
        authEmail: email,
        displayEmail: email,
        phoneNumber: '',
      },
    };
  }

  const digits = trimmed.replace(/[^0-9]/g, '');
  if (digits.length < 7) {
    return { ok: false, error: 'সঠিক মোবাইল নাম্বার লিখুন (যেমন: 01712345678 বা +8801712345678)।' };
  }

  const countryDigits = countryCode.replace(/[^0-9]/g, '');
  let e164 = '';
  if (trimmed.startsWith('+')) {
    e164 = `+${digits}`;
  } else if (
    countryDigits &&
    digits.startsWith(countryDigits) &&
    digits.length >= countryDigits.length + 6
  ) {
    e164 = `+${digits}`;
  } else {
    const localDigits = digits.replace(/^0+/, '');
    e164 = `${countryCode}${localDigits}`;
  }

  if (!/^\+[1-9]\d{6,14}$/.test(e164)) {
    return { ok: false, error: 'সঠিক কান্ট্রি কোডসহ মোবাইল নাম্বার লিখুন (যেমন: +8801712345678)।' };
  }

  const numericE164 = e164.slice(1);
  return {
    ok: true,
    value: {
      kind: 'phone',
      authEmail: `phone.${numericE164}@${INTERNAL_PHONE_AUTH_DOMAIN}`,
      displayEmail: '',
      phoneNumber: e164,
    },
  };
}

export async function compressAvatarFile(file: File): Promise<string> {
  if (!file.type.startsWith('image/')) {
    throw new Error('শুধুমাত্র ছবি (JPG, PNG, WebP) নির্বাচন করুন।');
  }
  const dataUrl = await new Promise<string>((resolve, reject) => {
    const reader = new FileReader();
    reader.onload = () => resolve(String(reader.result || ''));
    reader.onerror = () => reject(new Error('ছবি পড়া যায়নি।'));
    reader.readAsDataURL(file);
  });

  const img = await new Promise<HTMLImageElement>((resolve, reject) => {
    const image = new Image();
    image.onload = () => resolve(image);
    image.onerror = () => reject(new Error('ছবি লোড করা যায়নি।'));
    image.src = dataUrl;
  });

  const size = 160;
  const canvas = document.createElement('canvas');
  canvas.width = size;
  canvas.height = size;
  const ctx = canvas.getContext('2d');
  if (!ctx) throw new Error('ছবি প্রসেস করা যায়নি।');

  const minSide = Math.min(img.width, img.height);
  const sx = (img.width - minSide) / 2;
  const sy = (img.height - minSide) / 2;
  ctx.drawImage(img, sx, sy, minSide, minSide, 0, 0, size, size);

  let quality = 0.78;
  let out = canvas.toDataURL('image/jpeg', quality);
  while (out.length > 28000 && quality > 0.3) {
    quality -= 0.1;
    out = canvas.toDataURL('image/jpeg', quality);
  }
  return out;
}
