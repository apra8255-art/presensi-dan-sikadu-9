import {
  collection,
  doc,
  getDoc,
  getDocs,
  limit,
  onSnapshot,
  query,
  serverTimestamp,
  writeBatch,
  type DocumentData,
} from 'firebase/firestore';
import {
  auth,
  BOOTSTRAPPED_ADMIN_EMAIL,
  db,
  handleFirestoreError,
  OperationType,
} from '../firebase.ts';
import type {
  MasterDataExportPayload,
  MasterImportPayload,
  SikaduRole,
} from '../types.ts';

// Bounds synchronized verbatim with firebase-blueprint.json & firestore.rules
const MAX_LEN = {
  id: 128,
  logoDataUrl: 520000,
  principalName: 160,
  principalNip: 60,
  sourceOrigin: 200,
  nisn: 40,
  name: 160,
  className: 40,
  phone: 40,
  barcode: 80,
  day: 20,
  time: 10,
  jam: 20,
  status: 40,
  metode: 60,
  statusWa: 120,
  keterangan: 300,
  username: 64,
  subject: 80,
  teacherNip: 64,
  noteText: 2000,
} as const;

const VALID_ROLES: readonly SikaduRole[] = ['Admin', 'Kepsek', 'Wali', 'Guru', 'Siswa'];
const ISO_DATE_RE = /^[0-9]{4}-[0-9]{2}-[0-9]{2}$/;
const LOGO_PREFIXES = [
  'data:image/png;base64,',
  'data:image/jpeg;base64,',
  'data:image/jpg;base64,',
  'data:image/webp;base64,',
  'data:image/gif;base64,',
];

const BATCH_CHUNK_SIZE = 350;

export interface CloudSyncMeta {
  lastSyncedAtIso: string | null;
  lastSyncedBy: string;
  sourceOrigin: string;
  studentsCount: number;
  attendanceLogsCount: number;
  schedulesCount: number;
  sikaduAccountsCount: number;
  teacherNotesCount: number;
  hasLogo: boolean;
}

export interface CloudPullResult {
  payload: Omit<MasterImportPayload, 'mode'>;
  counts: {
    students: number;
    schedules: number;
    attendanceLogs: number;
    sikaduAccounts: number;
    teacherNotes: number;
    hasSettings: boolean;
    hasLogo: boolean;
  };
  syncMeta: CloudSyncMeta | null;
}

function clampStr(value: unknown, maxLen: number): string {
  if (value === null || value === undefined) return '';
  return String(value).trim().slice(0, maxLen);
}

function fnv1aHex(input: string): string {
  let hash = 0x811c9dc5;
  for (let i = 0; i < input.length; i += 1) {
    hash ^= input.charCodeAt(i);
    hash = Math.imul(hash, 0x01000193);
  }
  return (hash >>> 0).toString(16).padStart(8, '0');
}

function toSafeDocId(prefix: string, raw: string): string {
  const cleanPrefix = prefix.replace(/[^a-zA-Z0-9_-]/g, '_').slice(0, 20) || 'doc';
  const cleanRaw = raw.replace(/[^a-zA-Z0-9_-]/g, '_').replace(/_+/g, '_').replace(/^_+|_+$/g, '');
  const hash = fnv1aHex(`${prefix}:${raw}`);
  const head = cleanRaw.slice(0, MAX_LEN.id - cleanPrefix.length - hash.length - 2);
  return head ? `${cleanPrefix}_${head}_${hash}` : `${cleanPrefix}_${hash}`;
}

export function isValidCloudLogoDataUrl(val: string): boolean {
  if (val === '') return true;
  if (val.length < 25 || val.length > MAX_LEN.logoDataUrl) return false;
  return LOGO_PREFIXES.some((prefix) => val.startsWith(prefix));
}

function sanitizeLogoDataUrl(val: unknown): string {
  const trimmed = typeof val === 'string' ? val.trim() : '';
  return isValidCloudLogoDataUrl(trimmed) ? trimmed : '';
}

function isIsoDate(val: string): boolean {
  return val.length === 10 && ISO_DATE_RE.test(val);
}

function isValidRole(val: unknown): val is SikaduRole {
  return typeof val === 'string' && (VALID_ROLES as readonly string[]).includes(val);
}

function requireVerifiedUid(): string {
  const user = auth.currentUser;
  if (!user) {
    throw new Error('Silakan masuk dengan akun Google terlebih dahulu.');
  }
  if (!user.emailVerified) {
    throw new Error('Email akun Google belum terverifikasi.');
  }
  return user.uid;
}

export async function checkIsCurrentUserAdmin(): Promise<boolean> {
  const user = auth.currentUser;
  if (!user || !user.emailVerified) return false;
  if (user.email === BOOTSTRAPPED_ADMIN_EMAIL) return true;
  try {
    const snap = await getDoc(doc(db, 'admins', user.uid));
    return snap.exists();
  } catch {
    return false;
  }
}

/**
 * Subscribe to the dedicated public school logo document (`school_config/logo`).
 * Returns an unsubscribe function. Never writes inside the snapshot callback.
 */
export function subscribePublicSchoolLogo(
  onLogo: (logoDataUrl: string | null) => void,
): () => void {
  const logoRef = doc(db, 'school_config', 'logo');
  return onSnapshot(
    logoRef,
    (snapshot) => {
      if (!snapshot.exists()) {
        return;
      }
      const data = snapshot.data() as { dataUrl?: unknown; hasLogo?: unknown };
      const clean = sanitizeLogoDataUrl(data?.dataUrl);
      if (data?.hasLogo === true && clean) {
        onLogo(clean);
      } else if (data?.hasLogo === false) {
        onLogo(null);
      }
    },
    (error) => {
      // Log structured error context without crashing public scanner/login pages when offline
      try {
        handleFirestoreError(error, OperationType.GET, 'school_config/logo');
      } catch {
        // Public fallback already displays server/local logo gracefully
      }
    },
  );
}

/**
 * Push a logo update directly to Firestore (`school_config/logo`) if signed in as verified admin.
 * Returns true if synced to Firestore, false if skipped because user is not signed in.
 */
export async function syncSchoolLogoToCloud(logoDataUrl: string | null): Promise<boolean> {
  const user = auth.currentUser;
  if (!user || !user.emailVerified) return false;
  const isAdmin = await checkIsCurrentUserAdmin();
  if (!isAdmin) return false;

  const clean = sanitizeLogoDataUrl(logoDataUrl ?? '');
  const logoRef = doc(db, 'school_config', 'logo');
  try {
    const batch = writeBatch(db);
    batch.set(logoRef, {
      dataUrl: clean,
      hasLogo: clean !== '',
      updatedAt: serverTimestamp(),
      updatedBy: user.uid,
    });
    await batch.commit();
    return true;
  } catch (error) {
    handleFirestoreError(error, OperationType.WRITE, 'school_config/logo');
  }
}

export async function fetchCloudSyncMeta(): Promise<CloudSyncMeta | null> {
  requireVerifiedUid();
  try {
    const snap = await getDoc(doc(db, 'school_config', 'sync_meta'));
    if (!snap.exists()) return null;
    const d = snap.data() as DocumentData;
    const ts = d.lastSyncedAt as { toDate?: () => Date } | undefined;
    return {
      lastSyncedAtIso: typeof ts?.toDate === 'function' ? ts.toDate().toISOString() : null,
      lastSyncedBy: typeof d.lastSyncedBy === 'string' ? d.lastSyncedBy : '',
      sourceOrigin: typeof d.sourceOrigin === 'string' ? d.sourceOrigin : '',
      studentsCount: Number(d.studentsCount ?? 0),
      attendanceLogsCount: Number(d.attendanceLogsCount ?? 0),
      schedulesCount: Number(d.schedulesCount ?? 0),
      sikaduAccountsCount: Number(d.sikaduAccountsCount ?? 0),
      teacherNotesCount: Number(d.teacherNotesCount ?? 0),
      hasLogo: Boolean(d.hasLogo),
    };
  } catch (error) {
    handleFirestoreError(error, OperationType.GET, 'school_config/sync_meta');
  }
}

async function fetchExistingOwnerMap(collectionName: string, maxDocs: number): Promise<Map<string, string>> {
  const map = new Map<string, string>();
  try {
    const snap = await getDocs(query(collection(db, collectionName), limit(maxDocs)));
    for (const d of snap.docs) {
      const ownerUid = (d.data() as { ownerUid?: unknown }).ownerUid;
      if (typeof ownerUid === 'string' && ownerUid.length > 0 && ownerUid.length <= MAX_LEN.id) {
        map.set(d.id, ownerUid);
      }
    }
    return map;
  } catch (error) {
    handleFirestoreError(error, OperationType.LIST, collectionName);
  }
}

interface PendingOp {
  type: 'set' | 'delete';
  collectionName: string;
  docId: string;
  data?: Record<string, unknown>;
}

async function commitOperationsInChunks(
  ops: PendingOp[],
  onProgress?: (text: string) => void,
): Promise<void> {
  const totalBatches = Math.max(1, Math.ceil(ops.length / BATCH_CHUNK_SIZE));
  for (let i = 0; i < ops.length; i += BATCH_CHUNK_SIZE) {
    const chunk = ops.slice(i, i + BATCH_CHUNK_SIZE);
    const batchNum = Math.floor(i / BATCH_CHUNK_SIZE) + 1;
    onProgress?.(`Menyimpan ke Cloud Firestore (batch ${batchNum}/${totalBatches})...`);
    const batch = writeBatch(db);
    for (const op of chunk) {
      const ref = doc(db, op.collectionName, op.docId);
      if (op.type === 'delete') {
        batch.delete(ref);
      } else if (op.data) {
        batch.set(ref, op.data);
      }
    }
    try {
      await batch.commit();
    } catch (error) {
      const sample = chunk[0];
      handleFirestoreError(
        error,
        sample?.type === 'delete' ? OperationType.DELETE : OperationType.WRITE,
        sample ? `${sample.collectionName}/${sample.docId}` : null,
      );
    }
  }
}

/**
 * Push a full non-secret MasterDataExportPayload snapshot to Firestore so every URL
 * (published domain, preview URL, etc.) can pull or subscribe to the exact same data.
 * Password hashes, PINs, and Fonnte tokens are strictly excluded.
 */
export async function pushMasterSnapshotToFirestore(
  snapshot: MasterDataExportPayload,
  options?: {
    replaceCloud?: boolean;
    onProgress?: (text: string) => void;
  },
): Promise<CloudSyncMeta> {
  const uid = requireVerifiedUid();
  const replaceCloud = Boolean(options?.replaceCloud);
  const onProgress = options?.onProgress;

  onProgress?.('Memeriksa dokumen yang sudah ada di Cloud...');
  const [
    existingStudents,
    existingSchedules,
    existingAttendance,
    existingAccounts,
    existingNotes,
  ] = await Promise.all([
    fetchExistingOwnerMap('students', 2000),
    fetchExistingOwnerMap('schedules', 14),
    fetchExistingOwnerMap('attendance_logs', 5000),
    fetchExistingOwnerMap('sikadu_accounts', 2000),
    fetchExistingOwnerMap('teacher_notes', 5000),
  ]);

  const ops: PendingOp[] = [];
  const keepStudents = new Set<string>();
  const keepSchedules = new Set<string>();
  const keepAttendance = new Set<string>();
  const keepAccounts = new Set<string>();
  const keepNotes = new Set<string>();

  // 1. Dedicated Logo doc
  const cleanLogo = sanitizeLogoDataUrl(snapshot.settings?.schoolLogoData ?? '');
  const hasLogo = cleanLogo !== '';
  ops.push({
    type: 'set',
    collectionName: 'school_config',
    docId: 'logo',
    data: {
      dataUrl: cleanLogo,
      hasLogo,
      updatedAt: serverTimestamp(),
      updatedBy: uid,
    },
  });

  // 2. Non-secret school settings
  ops.push({
    type: 'set',
    collectionName: 'school_config',
    docId: 'settings',
    data: {
      principalName: clampStr(snapshot.settings?.principalName, MAX_LEN.principalName),
      principalNip: clampStr(snapshot.settings?.principalNip, MAX_LEN.principalNip),
      updatedAt: serverTimestamp(),
      updatedBy: uid,
    },
  });

  // 3. Students
  let studentsCount = 0;
  for (const s of snapshot.students || []) {
    const nisn = clampStr(s.nisn, MAX_LEN.nisn);
    const name = clampStr(s.name, MAX_LEN.name);
    if (!nisn || !name) continue;
    const docId = toSafeDocId('s', nisn);
    if (keepStudents.has(docId)) continue;
    keepStudents.add(docId);
    studentsCount += 1;
    ops.push({
      type: 'set',
      collectionName: 'students',
      docId,
      data: {
        nisn,
        name,
        className: clampStr(s.className, MAX_LEN.className),
        phone: clampStr(s.phone, MAX_LEN.phone),
        barcode: clampStr(s.barcode, MAX_LEN.barcode),
        updatedAt: serverTimestamp(),
        ownerUid: existingStudents.get(docId) ?? uid,
      },
    });
  }

  // 4. Schedules (weekday 1..6)
  let schedulesCount = 0;
  for (const sc of snapshot.schedules || []) {
    const dayOfWeek = Math.trunc(Number(sc.dayOfWeek));
    const day = clampStr(sc.day, MAX_LEN.day);
    const masuk = clampStr(sc.masuk, MAX_LEN.time);
    const pulang = clampStr(sc.pulang, MAX_LEN.time);
    if (!Number.isInteger(dayOfWeek) || dayOfWeek < 1 || dayOfWeek > 6 || !day || !masuk || !pulang) {
      continue;
    }
    const docId = `day_${dayOfWeek}`;
    if (keepSchedules.has(docId)) continue;
    keepSchedules.add(docId);
    schedulesCount += 1;
    ops.push({
      type: 'set',
      collectionName: 'schedules',
      docId,
      data: {
        dayOfWeek,
        day,
        masuk,
        pulang,
        updatedAt: serverTimestamp(),
        ownerUid: existingSchedules.get(docId) ?? uid,
      },
    });
  }

  // 5. Attendance Logs (deduplicated by date + nisn)
  let attendanceLogsCount = 0;
  for (const log of snapshot.attendanceLogs || []) {
    const attendanceDate = clampStr(log.attendanceDate, 10);
    const nisn = clampStr(log.nisn, MAX_LEN.nisn);
    if (!isIsoDate(attendanceDate) || !nisn) continue;
    const docId = toSafeDocId(`a_${attendanceDate}`, nisn);
    if (keepAttendance.has(docId)) continue;
    keepAttendance.add(docId);
    attendanceLogsCount += 1;
    ops.push({
      type: 'set',
      collectionName: 'attendance_logs',
      docId,
      data: {
        attendanceDate,
        nisn,
        studentName: clampStr(log.studentName, MAX_LEN.name),
        className: clampStr(log.className, MAX_LEN.className),
        jamMasuk: clampStr(log.jamMasuk || '-', MAX_LEN.jam),
        statusMasuk: clampStr(log.statusMasuk || 'HADIR MASUK', MAX_LEN.status),
        jamPulang: clampStr(log.jamPulang || '-', MAX_LEN.jam),
        statusPulang: clampStr(log.statusPulang || 'BELUM PULANG', MAX_LEN.status),
        metode: clampStr(log.metode || 'Scan', MAX_LEN.metode),
        statusWa: clampStr(log.statusWa || '-', MAX_LEN.statusWa),
        keterangan: clampStr(log.keterangan, MAX_LEN.keterangan),
        updatedAt: serverTimestamp(),
        ownerUid: existingAttendance.get(docId) ?? uid,
      },
    });
  }

  // 6. SIKADU Accounts (metadata only — strictly NO password hashes or secrets)
  let sikaduAccountsCount = 0;
  for (const acc of snapshot.sikaduAccounts || []) {
    if (!isValidRole(acc.role)) continue;
    const username = clampStr(acc.username, MAX_LEN.username);
    const name = clampStr(acc.name, MAX_LEN.name);
    if (!username || !name) continue;
    const docId = toSafeDocId(acc.role, username);
    if (keepAccounts.has(docId)) continue;
    keepAccounts.add(docId);
    sikaduAccountsCount += 1;
    ops.push({
      type: 'set',
      collectionName: 'sikadu_accounts',
      docId,
      data: {
        role: acc.role,
        username,
        name,
        className: clampStr(acc.className, MAX_LEN.className),
        subject: clampStr(acc.subject, MAX_LEN.subject),
        hasPassword: Boolean(acc.hasPassword),
        updatedAt: serverTimestamp(),
        ownerUid: existingAccounts.get(docId) ?? uid,
      },
    });
  }

  // 7. Teacher Notes
  let teacherNotesCount = 0;
  for (const note of snapshot.teacherNotes || []) {
    const noteDate = clampStr(note.noteDate, 10);
    const nisn = clampStr(note.nisn, MAX_LEN.nisn);
    const noteText = clampStr(note.noteText, MAX_LEN.noteText);
    if (!isIsoDate(noteDate) || !nisn || !noteText) continue;
    const docId = toSafeDocId(
      `n_${noteDate}`,
      `${nisn}_${note.teacherNip || ''}_${note.subject || ''}_${noteText}`,
    );
    if (keepNotes.has(docId)) continue;
    keepNotes.add(docId);
    teacherNotesCount += 1;
    ops.push({
      type: 'set',
      collectionName: 'teacher_notes',
      docId,
      data: {
        noteDate,
        subject: clampStr(note.subject || 'Umum', MAX_LEN.subject),
        className: clampStr(note.className, MAX_LEN.className),
        nisn,
        studentName: clampStr(note.studentName, MAX_LEN.name),
        teacherNip: clampStr(note.teacherNip, MAX_LEN.teacherNip),
        teacherName: clampStr(note.teacherName, MAX_LEN.name),
        noteText,
        updatedAt: serverTimestamp(),
        ownerUid: existingNotes.get(docId) ?? uid,
      },
    });
  }

  // Optional replace: delete cloud docs not present in the pushed snapshot
  if (replaceCloud) {
    for (const id of existingStudents.keys()) {
      if (!keepStudents.has(id)) ops.push({ type: 'delete', collectionName: 'students', docId: id });
    }
    for (const id of existingSchedules.keys()) {
      if (!keepSchedules.has(id)) ops.push({ type: 'delete', collectionName: 'schedules', docId: id });
    }
    for (const id of existingAttendance.keys()) {
      if (!keepAttendance.has(id)) {
        ops.push({ type: 'delete', collectionName: 'attendance_logs', docId: id });
      }
    }
    for (const id of existingAccounts.keys()) {
      if (!keepAccounts.has(id)) {
        ops.push({ type: 'delete', collectionName: 'sikadu_accounts', docId: id });
      }
    }
    for (const id of existingNotes.keys()) {
      if (!keepNotes.has(id)) ops.push({ type: 'delete', collectionName: 'teacher_notes', docId: id });
    }
  }

  // 8. Summary metadata
  const sourceOrigin = clampStr(
    typeof window !== 'undefined' ? window.location.origin : '',
    MAX_LEN.sourceOrigin,
  );
  ops.push({
    type: 'set',
    collectionName: 'school_config',
    docId: 'sync_meta',
    data: {
      lastSyncedAt: serverTimestamp(),
      lastSyncedBy: uid,
      sourceOrigin,
      studentsCount,
      attendanceLogsCount,
      schedulesCount,
      sikaduAccountsCount,
      teacherNotesCount,
      hasLogo,
    },
  });

  await commitOperationsInChunks(ops, onProgress);

  return {
    lastSyncedAtIso: new Date().toISOString(),
    lastSyncedBy: uid,
    sourceOrigin,
    studentsCount,
    attendanceLogsCount,
    schedulesCount,
    sikaduAccountsCount,
    teacherNotesCount,
    hasLogo,
  };
}

/**
 * Pull non-secret master data from Firestore using bounded one-time reads.
 * Returns a MasterImportPayload ready to be applied to the local/current server.
 */
export async function pullMasterSnapshotFromFirestore(
  onProgress?: (text: string) => void,
): Promise<CloudPullResult> {
  requireVerifiedUid();
  onProgress?.('Membaca data dari Cloud Firestore...');

  let logoSnap;
  let settingsSnap;
  let metaSnap;
  let studentsSnap;
  let schedulesSnap;
  let attendanceSnap;
  let accountsSnap;
  let notesSnap;

  try {
    [
      logoSnap,
      settingsSnap,
      metaSnap,
      studentsSnap,
      schedulesSnap,
      attendanceSnap,
      accountsSnap,
      notesSnap,
    ] = await Promise.all([
      getDoc(doc(db, 'school_config', 'logo')),
      getDoc(doc(db, 'school_config', 'settings')),
      getDoc(doc(db, 'school_config', 'sync_meta')),
      getDocs(query(collection(db, 'students'), limit(2000))),
      getDocs(query(collection(db, 'schedules'), limit(14))),
      getDocs(query(collection(db, 'attendance_logs'), limit(5000))),
      getDocs(query(collection(db, 'sikadu_accounts'), limit(2000))),
      getDocs(query(collection(db, 'teacher_notes'), limit(5000))),
    ]);
  } catch (error) {
    handleFirestoreError(error, OperationType.GET, 'school_config');
  }

  const students = studentsSnap.docs
    .map((d) => {
      const data = d.data() as DocumentData;
      return {
        nisn: clampStr(data.nisn, MAX_LEN.nisn),
        name: clampStr(data.name, MAX_LEN.name),
        className: clampStr(data.className, MAX_LEN.className),
        phone: clampStr(data.phone, MAX_LEN.phone),
        barcode: clampStr(data.barcode, MAX_LEN.barcode),
      };
    })
    .filter((s) => s.nisn && s.name);

  const schedules = schedulesSnap.docs
    .map((d) => {
      const data = d.data() as DocumentData;
      return {
        dayOfWeek: Math.trunc(Number(data.dayOfWeek)),
        day: clampStr(data.day, MAX_LEN.day),
        masuk: clampStr(data.masuk, MAX_LEN.time),
        pulang: clampStr(data.pulang, MAX_LEN.time),
      };
    })
    .filter(
      (sc) =>
        Number.isInteger(sc.dayOfWeek) &&
        sc.dayOfWeek >= 1 &&
        sc.dayOfWeek <= 6 &&
        sc.masuk &&
        sc.pulang,
    )
    .sort((a, b) => a.dayOfWeek - b.dayOfWeek);

  const attendanceLogs = attendanceSnap.docs
    .map((d) => {
      const data = d.data() as DocumentData;
      return {
        attendanceDate: clampStr(data.attendanceDate, 10),
        nisn: clampStr(data.nisn, MAX_LEN.nisn),
        studentName: clampStr(data.studentName, MAX_LEN.name),
        className: clampStr(data.className, MAX_LEN.className),
        jamMasuk: clampStr(data.jamMasuk || '-', MAX_LEN.jam),
        statusMasuk: clampStr(data.statusMasuk || 'HADIR MASUK', MAX_LEN.status),
        jamPulang: clampStr(data.jamPulang || '-', MAX_LEN.jam),
        statusPulang: clampStr(data.statusPulang || 'BELUM PULANG', MAX_LEN.status),
        metode: clampStr(data.metode || 'Cloud Sync', MAX_LEN.metode),
        statusWa: clampStr(data.statusWa || '-', MAX_LEN.statusWa),
        keterangan: clampStr(data.keterangan, MAX_LEN.keterangan),
      };
    })
    .filter((l) => isIsoDate(l.attendanceDate) && l.nisn);

  const sikaduAccounts = accountsSnap.docs
    .map((d) => {
      const data = d.data() as DocumentData;
      if (!isValidRole(data.role)) return null;
      const username = clampStr(data.username, MAX_LEN.username);
      const name = clampStr(data.name, MAX_LEN.name);
      if (!username || !name) return null;
      return {
        role: data.role,
        username,
        name,
        className: clampStr(data.className, MAX_LEN.className),
        subject: clampStr(data.subject, MAX_LEN.subject),
      };
    })
    .filter((a): a is NonNullable<typeof a> => a !== null);

  const teacherNotes = notesSnap.docs
    .map((d) => {
      const data = d.data() as DocumentData;
      return {
        noteDate: clampStr(data.noteDate, 10),
        subject: clampStr(data.subject || 'Umum', MAX_LEN.subject),
        className: clampStr(data.className, MAX_LEN.className),
        nisn: clampStr(data.nisn, MAX_LEN.nisn),
        teacherNip: clampStr(data.teacherNip, MAX_LEN.teacherNip),
        noteText: clampStr(data.noteText, MAX_LEN.noteText),
      };
    })
    .filter((n) => isIsoDate(n.noteDate) && n.nisn && n.noteText);

  const settingsData = settingsSnap.exists() ? (settingsSnap.data() as DocumentData) : null;
  const logoData = logoSnap.exists() ? (logoSnap.data() as DocumentData) : null;
  const cleanLogo = logoData ? sanitizeLogoDataUrl(logoData.dataUrl) : '';
  const hasLogo = Boolean(logoData?.hasLogo && cleanLogo);

  const principalName = settingsData
    ? clampStr(settingsData.principalName, MAX_LEN.principalName)
    : '';
  const principalNip = settingsData
    ? clampStr(settingsData.principalNip, MAX_LEN.principalNip)
    : '';

  const settings: MasterImportPayload['settings'] | undefined =
    principalName || principalNip || hasLogo
      ? {
          principalName: principalName || undefined,
          principalNip: principalNip || undefined,
          schoolLogoData: hasLogo ? cleanLogo : undefined,
        }
      : undefined;

  let syncMeta: CloudSyncMeta | null = null;
  if (metaSnap.exists()) {
    const md = metaSnap.data() as DocumentData;
    const ts = md.lastSyncedAt as { toDate?: () => Date } | undefined;
    syncMeta = {
      lastSyncedAtIso: typeof ts?.toDate === 'function' ? ts.toDate().toISOString() : null,
      lastSyncedBy: typeof md.lastSyncedBy === 'string' ? md.lastSyncedBy : '',
      sourceOrigin: typeof md.sourceOrigin === 'string' ? md.sourceOrigin : '',
      studentsCount: Number(md.studentsCount ?? 0),
      attendanceLogsCount: Number(md.attendanceLogsCount ?? 0),
      schedulesCount: Number(md.schedulesCount ?? 0),
      sikaduAccountsCount: Number(md.sikaduAccountsCount ?? 0),
      teacherNotesCount: Number(md.teacherNotesCount ?? 0),
      hasLogo: Boolean(md.hasLogo),
    };
  }

  return {
    payload: {
      students: students.length > 0 ? students : undefined,
      schedules: schedules.length > 0 ? schedules : undefined,
      attendanceLogs: attendanceLogs.length > 0 ? attendanceLogs : undefined,
      sikaduAccounts: sikaduAccounts.length > 0 ? sikaduAccounts : undefined,
      teacherNotes: teacherNotes.length > 0 ? teacherNotes : undefined,
      settings,
    },
    counts: {
      students: students.length,
      schedules: schedules.length,
      attendanceLogs: attendanceLogs.length,
      sikaduAccounts: sikaduAccounts.length,
      teacherNotes: teacherNotes.length,
      hasSettings: Boolean(principalName || principalNip),
      hasLogo,
    },
    syncMeta,
  };
}
