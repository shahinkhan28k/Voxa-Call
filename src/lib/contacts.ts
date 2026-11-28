import type { SyncedPhoneContact } from '../types';

interface BrowserContactsManager {
  select(
    properties: Array<'name' | 'tel' | 'email'>,
    options?: { multiple?: boolean }
  ): Promise<Array<{ name?: string[]; tel?: string[] }>>;
}

declare global {
  interface Navigator {
    contacts?: BrowserContactsManager;
  }
  interface Window {
    ContactsManager?: unknown;
  }
}

export function normalizePhoneVariants(rawPhone: string): string[] {
  const stripped = rawPhone.trim().replace(/[\s\-().]/g, '');
  const digits = stripped.replace(/[^0-9]/g, '');
  if (digits.length < 6) return [];

  const set = new Set<string>([stripped, digits, `+${digits}`]);
  if (digits.startsWith('00') && digits.length > 8) {
    const intl = digits.slice(2);
    set.add(intl);
    set.add(`+${intl}`);
  }
  if (digits.startsWith('0') && digits.length >= 10) {
    set.add(`+88${digits}`);
    set.add(`88${digits}`);
    set.add(`+880${digits.slice(1)}`);
    set.add(digits.slice(1));
  }
  if (digits.startsWith('880') && digits.length >= 11) {
    set.add(`+${digits}`);
    set.add(`0${digits.slice(3)}`);
    set.add(digits.slice(3));
  }
  if (digits.length === 10 && digits.startsWith('1')) {
    set.add(`+880${digits}`);
    set.add(`880${digits}`);
    set.add(`0${digits}`);
  }
  if (digits.length >= 10) {
    set.add(digits.slice(-10));
    set.add(`0${digits.slice(-10)}`);
  }

  return Array.from(set).filter((v) => v.length >= 6 && v.length <= 32);
}

export function getCanonicalPhoneKey(rawPhone: string): string {
  const digits = rawPhone.replace(/[^0-9]/g, '');
  if (digits.length >= 10) return digits.slice(-10);
  return digits;
}

export function mergeSyncedPhoneContacts(
  existing: SyncedPhoneContact[],
  incoming: SyncedPhoneContact[]
): SyncedPhoneContact[] {
  const byKey = new Map<string, SyncedPhoneContact>();
  for (const item of [...existing, ...incoming]) {
    const key = getCanonicalPhoneKey(item.phone);
    if (!key || key.length < 6) continue;
    const prev = byKey.get(key);
    if (!prev) {
      byKey.set(key, item);
    } else {
      byKey.set(key, {
        ...prev,
        name:
          item.name && item.name !== item.phone && prev.name === prev.phone
            ? item.name
            : prev.name || item.name,
        normalizedPhones: Array.from(
          new Set([...prev.normalizedPhones, ...item.normalizedPhones])
        ),
      });
    }
  }
  return Array.from(byKey.values()).sort((a, b) => a.name.localeCompare(b.name));
}

export function parseVCardText(vcfText: string): SyncedPhoneContact[] {
  const cards = vcfText.split(/BEGIN:VCARD/i).slice(1);
  const parsed: SyncedPhoneContact[] = [];

  for (const card of cards) {
    const unfolded = card.replace(/\r?\n[ \t]/g, '');
    const lines = unfolded.split(/\r?\n/);
    let fullName = '';
    const phones: string[] = [];

    for (const line of lines) {
      const colonIdx = line.indexOf(':');
      if (colonIdx === -1) continue;
      const keyPart = line.slice(0, colonIdx).toUpperCase();
      const valPart = line.slice(colonIdx + 1).trim();
      if (!valPart) continue;

      if (keyPart === 'FN' || keyPart.startsWith('FN;')) {
        fullName = valPart;
      } else if (!fullName && (keyPart === 'N' || keyPart.startsWith('N;'))) {
        const parts = valPart.split(';').filter(Boolean);
        if (parts.length > 0) {
          fullName = parts.slice(0, 2).reverse().join(' ').trim();
        }
      } else if (keyPart === 'TEL' || keyPart.startsWith('TEL;')) {
        phones.push(valPart);
      }
    }

    for (const rawTel of phones) {
      const variants = normalizePhoneVariants(rawTel);
      if (variants.length === 0) continue;
      const cleanName = (fullName || rawTel).trim().slice(0, 80);
      parsed.push({
        id: `vc_${getCanonicalPhoneKey(rawTel)}_${Math.random().toString(36).slice(2, 6)}`,
        name: cleanName,
        phone: rawTel.trim(),
        normalizedPhones: variants,
      });
    }
  }

  return mergeSyncedPhoneContacts([], parsed);
}

export function parseManualPhoneContacts(rawText: string): SyncedPhoneContact[] {
  const lines = rawText
    .split(/\r?\n|;/)
    .map((l) => l.trim())
    .filter(Boolean);

  const parsed: SyncedPhoneContact[] = [];
  for (const line of lines) {
    const phoneMatch = line.match(/(\+?\d[\d\s\-().]{5,22}\d)/);
    if (!phoneMatch) continue;
    const rawPhone = phoneMatch[1].trim();
    const variants = normalizePhoneVariants(rawPhone);
    if (variants.length === 0) continue;
    const remainderName = line
      .replace(phoneMatch[0], '')
      .replace(/^[\s,:\-]+|[\s,:\-]+$/g, '')
      .trim();
    parsed.push({
      id: `man_${getCanonicalPhoneKey(rawPhone)}_${Math.random().toString(36).slice(2, 6)}`,
      name: (remainderName || rawPhone).slice(0, 80),
      phone: rawPhone,
      normalizedPhones: variants,
    });
  }
  return mergeSyncedPhoneContacts([], parsed);
}

export async function requestDevicePhoneContacts(): Promise<{
  supported: boolean;
  contacts: SyncedPhoneContact[];
  cancelled?: boolean;
}> {
  // 1. Native Android bridge if present
  const androidBridgeContacts = (
    window as unknown as {
      ClaroAndroid?: { getDeviceContacts?: () => string };
    }
  ).ClaroAndroid?.getDeviceContacts;

  if (typeof androidBridgeContacts === 'function') {
    try {
      const jsonStr = androidBridgeContacts();
      const rawList = JSON.parse(jsonStr || '[]') as Array<{ name?: string; phone?: string }>;
      const converted: SyncedPhoneContact[] = [];
      for (const item of rawList) {
        if (!item.phone) continue;
        const variants = normalizePhoneVariants(item.phone);
        if (variants.length === 0) continue;
        converted.push({
          id: `and_${getCanonicalPhoneKey(item.phone)}`,
          name: (item.name || item.phone).trim().slice(0, 80),
          phone: item.phone.trim(),
          normalizedPhones: variants,
        });
      }
      return { supported: true, contacts: mergeSyncedPhoneContacts([], converted) };
    } catch {
      // Fall through to browser Contact Picker API
    }
  }

  // 2. Android Chrome / PWA Contact Picker API
  if (typeof navigator !== 'undefined' && navigator.contacts && 'ContactsManager' in window) {
    try {
      const selected = await navigator.contacts.select(['name', 'tel'], { multiple: true });
      const converted: SyncedPhoneContact[] = [];
      for (const entry of selected) {
        const displayName = entry.name?.find((n) => Boolean(n && n.trim()))?.trim() || '';
        const tels = entry.tel || [];
        for (const tel of tels) {
          const variants = normalizePhoneVariants(tel);
          if (variants.length === 0) continue;
          converted.push({
            id: `mob_${getCanonicalPhoneKey(tel)}`,
            name: (displayName || tel).slice(0, 80),
            phone: tel.trim(),
            normalizedPhones: variants,
          });
        }
      }
      return {
        supported: true,
        contacts: mergeSyncedPhoneContacts([], converted),
        cancelled: selected.length === 0,
      };
    } catch {
      return { supported: true, contacts: [], cancelled: true };
    }
  }

  return { supported: false, contacts: [] };
}

export function buildInviteSmsUrl(name: string, phone: string, appUrl: string): string {
  const cleanPhone = phone.replace(/[^0-9+]/g, '');
  const firstName = name && name !== phone ? name.split(' ')[0] : 'Friend';
  const body = `Hey ${firstName}, join me on Voxa for private encrypted messaging & HD video calls! Download or open here: ${appUrl}`;
  const isApple =
    typeof navigator !== 'undefined' && /iPad|iPhone|iPod/.test(navigator.userAgent);
  const sep = isApple ? '&' : '?';
  return `sms:${cleanPhone}${sep}body=${encodeURIComponent(body)}`;
}
