import type { Connectivity } from './types';

/** Picks a device-type icon key from fields the provider already reports (model/name/supported).
 * Never infers a capability from this — purely cosmetic, for telling device rows apart at a glance. */
export type DeviceIconKind = 'purifier' | 'mobile' | 'other';
export function deviceIconKind(d: { model: string | null; name: string; supported: boolean }): DeviceIconKind {
  if (d.supported) return 'purifier';
  const probe = `${d.model ?? ''} ${d.name}`.toLowerCase();
  if (probe.includes('mobile') || probe.includes('phone') || probe.includes('tablet')) return 'mobile';
  return 'other';
}

export function connectivityLabel(c: Connectivity): string {
  switch (c) {
    case 'online': return 'Online';
    case 'partially_online': return 'Online (partial)';
    case 'offline': return 'Offline';
    default: return 'Status unknown';
  }
}
export function formatTime(ms: number | null): string {
  return ms == null ? 'Never read' : new Date(ms).toLocaleString();
}
