import { readFileSync } from 'fs';
import { join } from 'path';
import {
  assertFails, assertSucceeds, initializeTestEnvironment, RulesTestEnvironment,
} from '@firebase/rules-unit-testing';
import {
  addDoc, arrayRemove, arrayUnion, collection, deleteDoc, deleteField, doc, getDoc, getDocs, increment,
  query, setDoc, updateDoc, where,
} from 'firebase/firestore';

let env: RulesTestEnvironment;
const as = (uid: string) => env.authenticatedContext(uid).firestore();
const info = (displayName: string) => ({ displayName, nativeLang: 'en', targetLang: 'th' });

beforeAll(async () => {
  env = await initializeTestEnvironment({
    projectId: 'demo-penpal',
    firestore: { rules: readFileSync(join(__dirname, '../../firestore.rules'), 'utf8') },
  });
});
afterAll(() => env.cleanup());

beforeEach(async () => {
  await env.clearFirestore();
  await env.withSecurityRulesDisabled(async (ctx) => {
    const db = ctx.firestore();
    for (const uid of ['owner', 'partner', 'stranger']) {
      await setDoc(doc(db, 'users', uid), { uid, email: `${uid}@example.com`, expoPushTokens: [] });
      await setDoc(doc(db, 'usernames', `${uid}name`), { uid });
    }
    await setDoc(doc(db, 'lists/l1'), {
      name: 'Ours', ownerUid: 'owner', memberUids: ['owner', 'partner'],
      members: { owner: info('O'), partner: info('P') }, inviteCode: 'ABCDEFGH', wordCount: 0,
    });
    await setDoc(doc(db, 'lists/l1/words/w1'), { createdBy: 'owner', notes: '' });
    await setDoc(doc(db, 'invites/ABCDEFGH'), { code: 'ABCDEFGH', listId: 'l1', createdBy: 'owner' });
    await setDoc(doc(db, 'trades/owner_partner'), { pairKey: 'owner_partner', uids: ['owner', 'partner'] });
  });
});

describe('profiles', () => {
  it('are readable by the user and their trade partner only', async () => {
    await assertSucceeds(getDoc(doc(as('owner'), 'users/owner')));
    await assertSucceeds(getDoc(doc(as('partner'), 'users/owner')));
    await assertSucceeds(getDoc(doc(as('owner'), 'users/partner')));
    await assertFails(getDoc(doc(as('stranger'), 'users/owner')));
  });

  it('cannot be listed, and usernames resolve one at a time', async () => {
    await assertFails(getDocs(collection(as('partner'), 'users')));
    await assertFails(getDocs(collection(as('stranger'), 'usernames')));
    await assertSucceeds(getDoc(doc(as('stranger'), 'usernames/ownername')));
  });
});

describe('invites', () => {
  it('can be looked up by code but not listed', async () => {
    await assertSucceeds(getDoc(doc(as('stranger'), 'invites/ABCDEFGH')));
    await assertFails(getDocs(collection(as('stranger'), 'invites')));
  });

  it('can only be created and deleted by the list owner', async () => {
    const invite = (uid: string) => ({ code: 'NEWCODE2', listId: 'l1', createdBy: uid });
    await assertFails(setDoc(doc(as('partner'), 'invites/NEWCODE2'), invite('partner')));
    await assertSucceeds(setDoc(doc(as('owner'), 'invites/NEWCODE2'), invite('owner')));
    await assertFails(deleteDoc(doc(as('partner'), 'invites/ABCDEFGH')));
    await assertSucceeds(deleteDoc(doc(as('owner'), 'invites/ABCDEFGH')));
  });
});

describe('lists', () => {
  const list = (uid: string) => doc(as(uid), 'lists/l1');

  it('lets a user create a list with only themselves in it, and query their own', async () => {
    const lists = collection(as('stranger'), 'lists');
    const base = { ownerUid: 'stranger', members: { stranger: info('S') } };
    await assertSucceeds(addDoc(lists, { ...base, memberUids: ['stranger'] }));
    await assertFails(addDoc(lists, { ...base, memberUids: ['stranger', 'owner'] }));
    await assertSucceeds(getDocs(query(lists, where('memberUids', 'array-contains', 'stranger'))));
    await assertFails(getDocs(lists));
  });

  it('lets someone join by adding only themselves', async () => {
    await assertFails(getDoc(list('stranger')));
    await assertSucceeds(updateDoc(list('stranger'), {
      memberUids: arrayUnion('stranger'), 'members.stranger': info('S'), updatedAt: 1,
    }));
    await assertSucceeds(getDoc(list('stranger')));
  });

  it('blocks a joiner from taking over or changing the list', async () => {
    const join = { memberUids: arrayUnion('stranger'), 'members.stranger': info('S') };
    await assertFails(updateDoc(list('stranger'), { ...join, ownerUid: 'stranger' }));
    await assertFails(updateDoc(list('stranger'), { ...join, name: 'Mine' }));
    await assertFails(updateDoc(list('stranger'), { ...join, memberUids: ['stranger'] }));
    await assertFails(updateDoc(list('stranger'), { ...join, memberUids: arrayUnion('stranger', 'other') }));
    await assertFails(updateDoc(list('stranger'), { ...join, 'members.owner': info('X') }));
  });

  it('limits members to counters, their own info and leaving', async () => {
    await assertSucceeds(updateDoc(list('partner'), { wordCount: increment(1), updatedAt: 1 }));
    await assertSucceeds(updateDoc(list('partner'), { 'members.partner.displayName': 'New' }));
    await assertFails(updateDoc(list('partner'), { ownerUid: 'partner' }));
    await assertFails(updateDoc(list('partner'), { inviteCode: 'X' }));
    await assertFails(updateDoc(list('partner'), { 'members.owner.displayName': 'X' }));
    await assertFails(updateDoc(list('partner'), { memberUids: arrayRemove('owner') }));
    await assertSucceeds(updateDoc(list('partner'), {
      memberUids: arrayRemove('partner'), 'members.partner': deleteField(),
    }));
  });

  it('lets the owner rotate the code and remove, but not add, members', async () => {
    await assertSucceeds(updateDoc(list('owner'), { inviteCode: 'NEWCODE2' }));
    await assertFails(updateDoc(list('owner'), { memberUids: arrayUnion('stranger') }));
    await assertFails(updateDoc(list('owner'), { ownerUid: 'partner' }));
    await assertSucceeds(updateDoc(list('owner'), {
      memberUids: arrayRemove('partner'), members: { owner: info('O') },
    }));
    await assertFails(deleteDoc(list('partner')));
    await assertSucceeds(deleteDoc(list('owner')));
  });
});

describe('words', () => {
  it('must be created by a member under their own name', async () => {
    const words = (uid: string) => collection(as(uid), 'lists/l1/words');
    await assertSucceeds(addDoc(words('partner'), { createdBy: 'partner' }));
    await assertFails(addDoc(words('partner'), { createdBy: 'owner' }));
    await assertFails(addDoc(words('stranger'), { createdBy: 'stranger' }));
  });

  it('can be edited and deleted by any member, keeping the author', async () => {
    const word = (uid: string) => doc(as(uid), 'lists/l1/words/w1');
    await assertSucceeds(updateDoc(word('partner'), { notes: 'hi' }));
    await assertFails(updateDoc(word('partner'), { createdBy: 'partner' }));
    await assertFails(getDoc(word('stranger')));
    await assertSucceeds(deleteDoc(word('partner')));
  });
});
