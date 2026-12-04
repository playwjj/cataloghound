import { reactive } from 'vue';
import { api } from './api';

export interface Me {
  id: string;
  username: string;
  displayName: string;
  mustChangePassword: boolean;
  twoFactor: { policy: 'off' | 'optional' | 'required'; enabled: boolean; setupRequired: boolean };
  permissions: string[];
}

export const session = reactive<{ me: Me | null; loaded: boolean }>({ me: null, loaded: false });

export async function loadSession(): Promise<Me | null> {
  try {
    session.me = await api.get<Me>('/auth/me');
  } catch {
    session.me = null;
  }
  session.loaded = true;
  return session.me;
}

export function can(permission: string): boolean {
  const p = session.me?.permissions ?? [];
  return p.includes('*') || p.includes(permission);
}

export async function logout() {
  await api.post('/auth/logout').catch(() => {});
  session.me = null;
}
