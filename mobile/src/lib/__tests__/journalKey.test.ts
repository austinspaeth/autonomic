import { keyErrorWord, resolveKey } from '../journalKey';

function deps(over: Partial<Parameters<typeof resolveKey>[0]> = {}) {
  const calls = { read: 0, write: [] as string[], generate: 0 };
  const d: Parameters<typeof resolveKey>[0] = {
    available: true,
    read: () => { calls.read++; return null; },
    write: (k) => { calls.write.push(k); },
    generate: () => { calls.generate++; return 'NEWKEY0123456789'; },
    encryptedJournalExists: () => false,
    ...over,
  };
  return { d, calls };
}

describe('resolveKey', () => {
  it('returns the saved key and makes nothing', () => {
    const { d, calls } = deps({ read: () => 'SAVEDKEY' });
    expect(resolveKey(d)).toEqual({ kind: 'found', key: 'SAVEDKEY' });
    expect(calls.generate).toBe(0);
    expect(calls.write).toEqual([]);
  });

  it('a key read that THROWS is not a missing key: no key made, nothing written', () => {
    const { d, calls } = deps({ read: () => { throw new Error('User interaction is not allowed.'); } });
    expect(resolveKey(d)).toEqual({ kind: 'threw', reason: 'locked' });
    expect(calls.generate).toBe(0);
    expect(calls.write).toEqual([]);
  });

  it('a throw is never turned into a new key even with nothing on disk', () => {
    const { d, calls } = deps({ read: () => { throw new Error('boom'); }, encryptedJournalExists: () => false });
    expect(resolveKey(d).kind).toBe('threw');
    expect(calls.generate).toBe(0);
  });

  it('key missing with an encrypted journal on disk: NO new key, nothing written', () => {
    const { d, calls } = deps({ encryptedJournalExists: () => true });
    expect(resolveKey(d)).toEqual({ kind: 'missing' });
    expect(calls.generate).toBe(0);
    expect(calls.write).toEqual([]);
  });

  it('key missing with nothing on disk is a fresh install: makes and saves one', () => {
    const { d, calls } = deps();
    expect(resolveKey(d)).toEqual({ kind: 'new', key: 'NEWKEY0123456789' });
    expect(calls.write).toEqual(['NEWKEY0123456789']);
  });

  it('behaves as before when the disk cannot be inspected', () => {
    expect(resolveKey(deps({ encryptedJournalExists: () => null }).d).kind).toBe('new');
    expect(resolveKey(deps({ encryptedJournalExists: () => { throw new Error('no fs'); } }).d).kind).toBe('new');
  });

  it('a key that could not be SAVED is never used', () => {
    const { d } = deps({ write: () => { throw new Error('No keychain is available. You may need to restart your computer.'); } });
    expect(resolveKey(d)).toEqual({ kind: 'threw', reason: 'unavailable' });
  });

  it('reports a binary with no secure store, touching nothing', () => {
    const { d, calls } = deps({ available: false });
    expect(resolveKey(d)).toEqual({ kind: 'unsupported' });
    expect(calls.read).toBe(0);
  });
});

describe('keyErrorWord', () => {
  it('maps the sentences expo-secure-store produces to one word each', () => {
    expect(keyErrorWord(new Error('User interaction is not allowed.'))).toBe('locked');
    expect(keyErrorWord(new Error('Authentication failed. Provided passphrase/PIN is incorrect'))).toBe('auth');
    expect(keyErrorWord(new Error('Unable to decode the provided data.'))).toBe('decode');
    expect(keyErrorWord('Could not decrypt the value for SecureStore')).toBe('decrypt');
    expect(keyErrorWord(new Error('something nobody listed'))).toBe('other');
    expect(keyErrorWord(null)).toBe('other');
  });
});
