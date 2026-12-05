import { beforeEach, describe, expect, it, vi } from 'vitest';

// In-memory localStorage for the node test environment
const mem = new Map<string, string>();
vi.stubGlobal('localStorage', {
  getItem: (k: string) => mem.get(k) ?? null,
  setItem: (k: string, v: string) => { mem.set(k, String(v)); },
  removeItem: (k: string) => { mem.delete(k); },
});

const { api } = await import('../src/lib/api');
const { getSession, setSession } = await import('../src/lib/auth');
const { getCitizen, setCitizen } = await import('../src/lib/citizen');
const { signInOfficer } = await import('../src/components/Verify');

const future = new Date(Date.now() + 3600e3).toISOString();
const citizen = { token: 'citizen:usr_abc.1.sig', expiresAt: future, user: { id: 'usr_abc', name: 'Aakash', login: '98******10' } };

describe('switching from a citizen to an officer', () => {
  beforeEach(() => { mem.clear(); vi.restoreAllMocks(); });

  it('signs the citizen out, signs the officer in, then opens the officer desk', async () => {
    setCitizen(citizen);
    expect(getCitizen()).not.toBeNull();
    vi.spyOn(api, 'login').mockResolvedValue({ role: 'officer', token: 'officer.1.sig', expiresAt: future });
    const onSignedIn = vi.fn(() => {
      // By the time the app navigates, the roles have already switched
      expect(getCitizen()).toBeNull();
      expect(getSession()?.token).toBe('officer.1.sig');
    });
    await signInOfficer('4821', onSignedIn);
    expect(api.login).toHaveBeenCalledWith('4821');
    expect(onSignedIn).toHaveBeenCalledOnce();
    expect(getCitizen()).toBeNull();
    expect(getSession()?.token).toBe('officer.1.sig');
  });

  it('a wrong PIN keeps the citizen signed in and does not navigate', async () => {
    setCitizen(citizen);
    vi.spyOn(api, 'login').mockRejectedValue(new Error('Wrong PIN'));
    const onSignedIn = vi.fn();
    await expect(signInOfficer('0000', onSignedIn)).rejects.toThrow('Wrong PIN');
    expect(onSignedIn).not.toHaveBeenCalled();
    expect(getCitizen()?.user.id).toBe('usr_abc');
    expect(getSession()).toBeNull();
  });

  it('officer sign-out leaves nobody signed in', () => {
    setSession({ token: 'officer.1.sig', expiresAt: future });
    setSession(null);
    expect(getSession()).toBeNull();
    expect(getCitizen()).toBeNull();
  });
});
