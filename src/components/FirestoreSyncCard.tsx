import { useCallback, useEffect, useState } from 'react';
import { onAuthStateChanged, signInWithPopup, type User } from 'firebase/auth';
import {
  CheckCircle2,
  Cloud,
  CloudDownload,
  CloudUpload,
  Loader2,
  LogOut,
  RefreshCw,
  ShieldAlert,
  ShieldCheck,
  X,
} from 'lucide-react';
import {
  auth,
  BOOTSTRAPPED_ADMIN_EMAIL,
  getFriendlyFirestoreError,
  googleCloudProvider,
} from '../firebase.ts';
import type { MasterDataExportPayload, MasterImportMode } from '../types.ts';
import { api, UnauthorizedError } from '../utils/api.ts';
import {
  checkIsCurrentUserAdmin,
  fetchCloudSyncMeta,
  pullMasterSnapshotFromFirestore,
  pushMasterSnapshotToFirestore,
  type CloudPullResult,
  type CloudSyncMeta,
} from '../utils/firestoreSync.ts';

interface FirestoreSyncCardProps {
  token: string;
  onUnauthorized: () => void;
  fetchExportPayload: () => Promise<MasterDataExportPayload | null>;
  onLogoChange?: (logoData: string | null) => void;
  onRestored: () => Promise<void> | void;
}

function formatSyncTimestamp(iso: string | null): string {
  if (!iso) return 'Belum pernah disinkronkan';
  try {
    return new Date(iso).toLocaleString('id-ID', {
      day: '2-digit',
      month: 'short',
      year: 'numeric',
      hour: '2-digit',
      minute: '2-digit',
    });
  } catch {
    return iso;
  }
}

export function FirestoreSyncCard({
  token,
  onUnauthorized,
  fetchExportPayload,
  onLogoChange,
  onRestored,
}: FirestoreSyncCardProps) {
  const [authReady, setAuthReady] = useState(false);
  const [firebaseUser, setFirebaseUser] = useState<User | null>(null);
  const [isAdminUser, setIsAdminUser] = useState(false);
  const [isSigningIn, setIsSigningIn] = useState(false);
  const [authNotice, setAuthNotice] = useState<string | null>(null);

  const [cloudMeta, setCloudMeta] = useState<CloudSyncMeta | null>(null);
  const [loadingMeta, setLoadingMeta] = useState(false);

  const [replaceCloudOnPush, setReplaceCloudOnPush] = useState(false);
  const [busyAction, setBusyAction] = useState<'push' | 'pull' | 'apply' | null>(null);
  const [progressText, setProgressText] = useState<string>('');
  const [statusMessage, setStatusMessage] = useState<{
    text: string;
    isError: boolean;
  } | null>(null);

  const [pullPreview, setPullPreview] = useState<CloudPullResult | null>(null);
  const [restoreMode, setRestoreMode] = useState<MasterImportMode>('merge');

  const refreshMeta = useCallback(async () => {
    setLoadingMeta(true);
    try {
      const meta = await fetchCloudSyncMeta();
      setCloudMeta(meta);
    } catch (err) {
      setStatusMessage({
        text: getFriendlyFirestoreError(err),
        isError: true,
      });
    } finally {
      setLoadingMeta(false);
    }
  }, []);

  useEffect(() => {
    let active = true;
    const unsubscribe = onAuthStateChanged(auth, (user) => {
      if (!active) return;
      setFirebaseUser(user);
      if (!user) {
        setIsAdminUser(false);
        setCloudMeta(null);
        setAuthReady(true);
        return;
      }
      void checkIsCurrentUserAdmin().then((allowed) => {
        if (!active) return;
        setIsAdminUser(allowed);
        setAuthReady(true);
        if (allowed) {
          void refreshMeta();
        }
      });
    });
    return () => {
      active = false;
      unsubscribe();
    };
  }, [refreshMeta]);

  const handleGoogleSignIn = async () => {
    setIsSigningIn(true);
    setAuthNotice(null);
    setStatusMessage(null);
    try {
      await signInWithPopup(auth, googleCloudProvider);
    } catch (err) {
      const msg = err instanceof Error ? err.message : '';
      setAuthNotice(
        msg.toLowerCase().includes('popup') || msg.toLowerCase().includes('cancel')
          ? 'Login Google dibatalkan atau pop-up diblokir. Pastikan pop-up diizinkan lalu coba lagi.'
          : msg || 'Gagal masuk dengan akun Google.',
      );
    } finally {
      setIsSigningIn(false);
    }
  };

  const handleGoogleSignOut = async () => {
    setStatusMessage(null);
    setPullPreview(null);
    setCloudMeta(null);
    await auth.signOut();
  };

  const handlePushToCloud = async () => {
    setStatusMessage(null);
    setPullPreview(null);
    setBusyAction('push');
    setProgressText('Mengambil data terbaru dari server...');
    try {
      const snapshot = await fetchExportPayload();
      if (!snapshot) return;

      const meta = await pushMasterSnapshotToFirestore(snapshot, {
        replaceCloud: replaceCloudOnPush,
        onProgress: setProgressText,
      });
      setCloudMeta(meta);
      if (snapshot.settings?.schoolLogoData) {
        onLogoChange?.(snapshot.settings.schoolLogoData);
      }
      setStatusMessage({
        text: `Sinkronisasi ke Cloud Firestore berhasil: ${meta.studentsCount} siswa, ${meta.attendanceLogsCount} log presensi, ${meta.schedulesCount} jadwal, ${meta.sikaduAccountsCount} akun, ${meta.teacherNotesCount} catatan guru${meta.hasLogo ? ', dan logo sekolah' : ''}.`,
        isError: false,
      });
    } catch (err) {
      if (err instanceof UnauthorizedError) {
        onUnauthorized();
        return;
      }
      setStatusMessage({
        text: getFriendlyFirestoreError(err),
        isError: true,
      });
    } finally {
      setBusyAction(null);
      setProgressText('');
    }
  };

  const handlePullPreview = async () => {
    setStatusMessage(null);
    setPullPreview(null);
    setBusyAction('pull');
    setProgressText('Mengambil data dari Cloud Firestore...');
    try {
      const result = await pullMasterSnapshotFromFirestore(setProgressText);
      const totalItems =
        result.counts.students +
        result.counts.schedules +
        result.counts.attendanceLogs +
        result.counts.sikaduAccounts +
        result.counts.teacherNotes +
        (result.counts.hasSettings || result.counts.hasLogo ? 1 : 0);

      if (result.syncMeta) {
        setCloudMeta(result.syncMeta);
      }

      if (totalItems === 0) {
        setStatusMessage({
          text: 'Database Cloud Firestore masih kosong. Klik "Simpan & Sinkronkan ke Cloud" dari URL yang sudah berisi data terlebih dahulu.',
          isError: true,
        });
        return;
      }

      setPullPreview(result);
    } catch (err) {
      setStatusMessage({
        text: getFriendlyFirestoreError(err),
        isError: true,
      });
    } finally {
      setBusyAction(null);
      setProgressText('');
    }
  };

  const handleApplyCloudData = async () => {
    if (!pullPreview) return;
    setStatusMessage(null);
    setBusyAction('apply');
    setProgressText('Menerapkan data Cloud ke URL ini...');
    try {
      const res = await api.importMasterData(token, {
        mode: restoreMode,
        ...pullPreview.payload,
      });
      if (res.success) {
        if (res.summary.logoUpdated && pullPreview.payload.settings?.schoolLogoData) {
          onLogoChange?.(pullPreview.payload.settings.schoolLogoData);
        }
        setPullPreview(null);
        setStatusMessage({
          text: `Data dari Cloud Firestore berhasil diterapkan ke URL ini: ${res.message}`,
          isError: false,
        });
        await onRestored();
      } else {
        setStatusMessage({
          text: res.message || 'Gagal menerapkan data dari Cloud Firestore.',
          isError: true,
        });
      }
    } catch (err) {
      if (err instanceof UnauthorizedError) {
        onUnauthorized();
        return;
      }
      setStatusMessage({
        text: 'Gagal menghubungi server saat menerapkan data Cloud.',
        isError: true,
      });
    } finally {
      setBusyAction(null);
      setProgressText('');
    }
  };

  return (
    <section className="bg-slate-900 border border-cyan-500/35 rounded-2xl p-6 space-y-4">
      <div className="flex flex-wrap items-start justify-between gap-3 border-b border-slate-800 pb-4">
        <div className="flex items-start gap-3">
          <Cloud className="w-5 h-5 text-cyan-400 mt-0.5 shrink-0" />
          <div>
            <h3 className="text-base font-bold text-slate-100">
              Sinkronisasi Database Online (Cloud Firestore)
            </h3>
            <p className="text-xs text-slate-400 mt-0.5">
              Hubungkan logo sekolah, data siswa, jadwal, presensi, akun SIKADU, dan catatan guru antar semua URL (termasuk <span className="font-mono text-slate-300">presensi-2.ai.studio</span> dan Preview).
            </p>
          </div>
        </div>

        <div className="flex flex-wrap items-center gap-2">
          {firebaseUser && isAdminUser && (
            <button
              type="button"
              disabled={loadingMeta || busyAction !== null}
              onClick={() => void refreshMeta()}
              className="px-3 py-1.5 rounded-lg bg-slate-800 hover:bg-slate-700 border border-slate-700 text-xs font-semibold text-slate-200 flex items-center gap-1.5 cursor-pointer disabled:opacity-60"
            >
              <RefreshCw className={`w-3.5 h-3.5 ${loadingMeta ? 'animate-spin' : ''}`} />
              <span>Cek Status Cloud</span>
            </button>
          )}
          {firebaseUser && (
            <button
              type="button"
              disabled={busyAction !== null}
              onClick={() => void handleGoogleSignOut()}
              className="px-3 py-1.5 rounded-lg bg-slate-800 hover:bg-slate-700 border border-slate-700 text-xs font-semibold text-slate-200 flex items-center gap-1.5 cursor-pointer disabled:opacity-60"
            >
              <LogOut className="w-3.5 h-3.5" />
              <span>Keluar Google</span>
            </button>
          )}
        </div>
      </div>

      <div className="bg-cyan-500/10 border border-cyan-500/25 rounded-xl p-3.5 flex items-start gap-2.5 text-xs text-cyan-100">
        <ShieldAlert className="w-4 h-4 text-cyan-400 shrink-0 mt-0.5" />
        <p className="leading-relaxed">
          Demi keamanan, <strong>password hash user, PIN Admin Presensi, dan token Fonnte tidak disimpan di Cloud Firestore</strong>. Logo sekolah tersinkronisasi otomatis secara live di semua URL setelah disimpan.
        </p>
      </div>

      {!authReady ? (
        <div className="py-6 flex items-center justify-center gap-2 text-xs text-slate-400">
          <Loader2 className="w-4 h-4 animate-spin text-cyan-400" />
          <span>Memeriksa sesi Cloud Firestore...</span>
        </div>
      ) : !firebaseUser ? (
        <div className="bg-slate-950 border border-slate-800 rounded-xl p-5 flex flex-col sm:flex-row sm:items-center justify-between gap-4">
          <div className="space-y-1.5 max-w-xl">
            <div className="flex items-center gap-2 text-xs font-bold text-slate-100">
              <ShieldCheck className="w-4 h-4 text-cyan-400 shrink-0" />
              <span>Masuk Akun Google Admin untuk Sinkronisasi Cloud</span>
            </div>
            <p className="text-xs text-slate-400 leading-relaxed">
              Gunakan akun Google admin terverifikasi (<strong>{BOOTSTRAPPED_ADMIN_EMAIL}</strong>) untuk mengirim atau menarik data antar URL dengan aman.
            </p>
            {authNotice && <p className="text-xs text-amber-300 pt-1">{authNotice}</p>}
          </div>

          <button
            type="button"
            disabled={isSigningIn}
            onClick={() => void handleGoogleSignIn()}
            className="shrink-0 inline-flex items-center justify-center gap-3 h-10 px-4 rounded-full bg-white hover:bg-slate-50 active:bg-slate-100 border border-[#747775] text-[#1f1f1f] text-sm font-medium shadow-sm transition-colors cursor-pointer disabled:opacity-60"
          >
            {isSigningIn ? (
              <Loader2 className="w-4 h-4 animate-spin text-slate-700" />
            ) : (
              <svg
                version="1.1"
                xmlns="http://www.w3.org/2000/svg"
                viewBox="0 0 48 48"
                className="w-[18px] h-[18px] shrink-0 block"
              >
                <path
                  fill="#EA4335"
                  d="M24 9.5c3.54 0 6.71 1.22 9.21 3.6l6.85-6.85C35.9 2.38 30.47 0 24 0 14.62 0 6.51 5.38 2.56 13.22l7.98 6.19C12.43 13.72 17.74 9.5 24 9.5z"
                />
                <path
                  fill="#4285F4"
                  d="M46.98 24.55c0-1.57-.15-3.09-.38-4.55H24v9.02h12.94c-.58 2.96-2.26 5.48-4.78 7.18l7.73 6c4.51-4.18 7.09-10.36 7.09-17.65z"
                />
                <path
                  fill="#FBBC05"
                  d="M10.53 28.59c-.48-1.45-.76-2.99-.76-4.59s.27-3.14.76-4.59l-7.98-6.19C.92 16.46 0 20.12 0 24c0 3.88.92 7.54 2.56 10.78l7.97-6.19z"
                />
                <path
                  fill="#34A853"
                  d="M24 48c6.48 0 11.93-2.13 15.89-5.81l-7.73-6c-2.15 1.45-4.92 2.3-8.16 2.3-6.26 0-11.57-4.22-13.47-9.91l-7.98 6.19C6.51 42.62 14.62 48 24 48z"
                />
                <path fill="none" d="M0 0h48v48H0z" />
              </svg>
            )}
            <span>{isSigningIn ? 'Menghubungkan...' : 'Sign in with Google'}</span>
          </button>
        </div>
      ) : !isAdminUser ? (
        <div className="bg-amber-500/10 border border-amber-500/35 rounded-xl p-4 text-xs text-amber-200 space-y-1">
          <div className="font-bold">Akun Google ini belum terdaftar sebagai admin Cloud Firestore.</div>
          <p className="text-amber-100/90">
            Saat ini Anda masuk sebagai <span className="font-mono">{firebaseUser.email || 'akun tidak dikenal'}</span>. Silakan keluar lalu masuk menggunakan <strong>{BOOTSTRAPPED_ADMIN_EMAIL}</strong>.
          </p>
        </div>
      ) : (
        <div className="space-y-4">
          {/* Active Admin Status */}
          <div className="flex flex-wrap items-center justify-between gap-2 bg-emerald-500/10 border border-emerald-500/30 rounded-xl px-4 py-2.5 text-xs">
            <div className="flex items-center gap-2 min-w-0">
              <CheckCircle2 className="w-4 h-4 text-emerald-400 shrink-0" />
              <span className="text-emerald-200 font-semibold">Terhubung Cloud Firestore:</span>
              <span className="text-white font-medium break-all">{firebaseUser.email}</span>
            </div>
            <span className="text-[11px] text-emerald-300">
              Terakhir sinkron: {formatSyncTimestamp(cloudMeta?.lastSyncedAtIso ?? null)}
            </span>
          </div>

          {/* Cloud Summary Counters */}
          {cloudMeta && (
            <div className="space-y-2">
              <div className="grid grid-cols-2 sm:grid-cols-3 lg:grid-cols-6 gap-2 text-center text-[11px]">
                <div className="bg-slate-950 border border-slate-800 rounded-lg p-2.5">
                  <div className="font-extrabold text-amber-400 text-sm tabular-nums">
                    {cloudMeta.studentsCount}
                  </div>
                  <div className="text-slate-400">Siswa di Cloud</div>
                </div>
                <div className="bg-slate-950 border border-slate-800 rounded-lg p-2.5">
                  <div className="font-extrabold text-emerald-400 text-sm tabular-nums">
                    {cloudMeta.attendanceLogsCount}
                  </div>
                  <div className="text-slate-400">Log Presensi</div>
                </div>
                <div className="bg-slate-950 border border-slate-800 rounded-lg p-2.5">
                  <div className="font-extrabold text-sky-400 text-sm tabular-nums">
                    {cloudMeta.schedulesCount}
                  </div>
                  <div className="text-slate-400">Jadwal</div>
                </div>
                <div className="bg-slate-950 border border-slate-800 rounded-lg p-2.5">
                  <div className="font-extrabold text-blue-400 text-sm tabular-nums">
                    {cloudMeta.sikaduAccountsCount}
                  </div>
                  <div className="text-slate-400">Akun SIKADU</div>
                </div>
                <div className="bg-slate-950 border border-slate-800 rounded-lg p-2.5">
                  <div className="font-extrabold text-violet-400 text-sm tabular-nums">
                    {cloudMeta.teacherNotesCount}
                  </div>
                  <div className="text-slate-400">Catatan Guru</div>
                </div>
                <div className="bg-slate-950 border border-slate-800 rounded-lg p-2.5">
                  <div className="font-extrabold text-slate-200 text-sm">
                    {cloudMeta.hasLogo ? 'Tersedia' : 'Kosong'}
                  </div>
                  <div className="text-slate-400">Logo Sekolah</div>
                </div>
              </div>
              {cloudMeta.sourceOrigin && (
                <p className="text-[11px] text-slate-500">
                  Sumber sinkronisasi terakhir: <span className="font-mono text-slate-400">{cloudMeta.sourceOrigin}</span>
                </p>
              )}
            </div>
          )}

          {/* Action Cards */}
          <div className="grid grid-cols-1 lg:grid-cols-2 gap-4">
            <div className="bg-slate-950 border border-slate-800 rounded-xl p-4 space-y-3">
              <div>
                <h4 className="text-xs font-bold text-slate-100">
                  1. Kirim Data dari URL Ini ke Cloud
                </h4>
                <p className="text-[11px] text-slate-400 mt-0.5">
                  Unggah seluruh data &amp; logo dari URL saat ini agar langsung dapat dipakai di URL lain.
                </p>
              </div>
              <label className="flex items-center gap-2 text-[11px] text-slate-300 cursor-pointer">
                <input
                  type="checkbox"
                  checked={replaceCloudOnPush}
                  disabled={busyAction !== null}
                  onChange={(e) => setReplaceCloudOnPush(e.target.checked)}
                  className="accent-cyan-500"
                />
                <span>Hapus data lama di Cloud yang tidak ada di URL ini</span>
              </label>
              <button
                type="button"
                disabled={busyAction !== null}
                onClick={() => void handlePushToCloud()}
                className="w-full py-2.5 px-4 rounded-xl bg-cyan-600 hover:bg-cyan-500 disabled:opacity-60 text-white text-xs font-bold flex items-center justify-center gap-2 cursor-pointer transition-colors"
              >
                {busyAction === 'push' ? (
                  <Loader2 className="w-4 h-4 animate-spin" />
                ) : (
                  <CloudUpload className="w-4 h-4" />
                )}
                <span>
                  {busyAction === 'push'
                    ? 'Menyinkronkan...'
                    : 'Simpan & Sinkronkan ke Cloud'}
                </span>
              </button>
            </div>

            <div className="bg-slate-950 border border-slate-800 rounded-xl p-4 space-y-3">
              <div>
                <h4 className="text-xs font-bold text-slate-100">
                  2. Tarik Data dari Cloud ke URL Ini
                </h4>
                <p className="text-[11px] text-slate-400 mt-0.5">
                  Ambil data terbaru dari Cloud Firestore dan pratinjau sebelum diterapkan ke server URL ini.
                </p>
              </div>
              <div className="text-[11px] text-slate-400">
                Aman digunakan di <span className="font-mono text-slate-300">presensi-2.ai.studio</span> maupun URL Preview untuk menyamakan seluruh isi database.
              </div>
              <button
                type="button"
                disabled={busyAction !== null}
                onClick={() => void handlePullPreview()}
                className="w-full py-2.5 px-4 rounded-xl bg-sky-600 hover:bg-sky-500 disabled:opacity-60 text-white text-xs font-bold flex items-center justify-center gap-2 cursor-pointer transition-colors"
              >
                {busyAction === 'pull' ? (
                  <Loader2 className="w-4 h-4 animate-spin" />
                ) : (
                  <CloudDownload className="w-4 h-4" />
                )}
                <span>
                  {busyAction === 'pull'
                    ? 'Membaca Cloud...'
                    : 'Baca & Tarik Data dari Cloud'}
                </span>
              </button>
            </div>
          </div>

          {busyAction && progressText && (
            <div className="flex items-center gap-2 text-xs text-cyan-300">
              <Loader2 className="w-3.5 h-3.5 animate-spin shrink-0" />
              <span>{progressText}</span>
            </div>
          )}

          {/* Pull Preview Confirmation */}
          {pullPreview && (
            <div className="bg-slate-950 border border-sky-500/40 rounded-xl p-4 space-y-3">
              <div className="flex flex-wrap items-center justify-between gap-2">
                <div className="text-xs text-slate-200">
                  <span className="font-bold text-sky-300">Pratinjau Data Cloud Firestore</span>{' '}
                  <span className="text-[11px] text-slate-400">
                    ({formatSyncTimestamp(pullPreview.syncMeta?.lastSyncedAtIso ?? null)})
                  </span>
                </div>
                <button
                  type="button"
                  disabled={busyAction === 'apply'}
                  onClick={() => setPullPreview(null)}
                  className="text-xs text-slate-400 hover:text-slate-200 inline-flex items-center gap-1 cursor-pointer"
                >
                  <X className="w-3.5 h-3.5" />
                  <span>Batal</span>
                </button>
              </div>

              <div className="grid grid-cols-2 sm:grid-cols-3 lg:grid-cols-6 gap-2 text-center text-[11px]">
                <div className="bg-slate-900 border border-slate-800 rounded-lg p-2">
                  <div className="font-extrabold text-amber-400 text-sm tabular-nums">
                    {pullPreview.counts.students}
                  </div>
                  <div className="text-slate-400">Siswa</div>
                </div>
                <div className="bg-slate-900 border border-slate-800 rounded-lg p-2">
                  <div className="font-extrabold text-emerald-400 text-sm tabular-nums">
                    {pullPreview.counts.attendanceLogs}
                  </div>
                  <div className="text-slate-400">Log Presensi</div>
                </div>
                <div className="bg-slate-900 border border-slate-800 rounded-lg p-2">
                  <div className="font-extrabold text-sky-400 text-sm tabular-nums">
                    {pullPreview.counts.schedules}
                  </div>
                  <div className="text-slate-400">Jadwal</div>
                </div>
                <div className="bg-slate-900 border border-slate-800 rounded-lg p-2">
                  <div className="font-extrabold text-blue-400 text-sm tabular-nums">
                    {pullPreview.counts.sikaduAccounts}
                  </div>
                  <div className="text-slate-400">Akun User</div>
                </div>
                <div className="bg-slate-900 border border-slate-800 rounded-lg p-2">
                  <div className="font-extrabold text-violet-400 text-sm tabular-nums">
                    {pullPreview.counts.teacherNotes}
                  </div>
                  <div className="text-slate-400">Catatan Guru</div>
                </div>
                <div className="bg-slate-900 border border-slate-800 rounded-lg p-2">
                  <div className="font-extrabold text-slate-200 text-sm">
                    {pullPreview.counts.hasLogo ? 'Ya' : 'Tidak'}
                  </div>
                  <div className="text-slate-400">Logo</div>
                </div>
              </div>

              <div className="flex flex-wrap items-center gap-3">
                <select
                  value={restoreMode}
                  disabled={busyAction === 'apply'}
                  onChange={(e) => setRestoreMode(e.target.value as MasterImportMode)}
                  className="flex-1 min-w-[220px] bg-slate-900 border border-slate-700 rounded-lg px-3 py-2 text-xs text-slate-100 focus:outline-none focus:border-sky-500"
                >
                  <option value="merge">Gabung &amp; Perbarui (Aman — data lama tetap ada)</option>
                  <option value="replace">Ganti Data Lama (samakan persis dengan Cloud)</option>
                </select>
                <button
                  type="button"
                  disabled={busyAction === 'apply'}
                  onClick={() => void handleApplyCloudData()}
                  className="px-4 py-2 rounded-xl bg-sky-600 hover:bg-sky-500 disabled:opacity-60 text-white text-xs font-bold inline-flex items-center gap-2 cursor-pointer"
                >
                  {busyAction === 'apply' ? (
                    <Loader2 className="w-4 h-4 animate-spin" />
                  ) : (
                    <CheckCircle2 className="w-4 h-4" />
                  )}
                  <span>
                    {busyAction === 'apply'
                      ? 'Menerapkan...'
                      : 'Konfirmasi & Terapkan Data Cloud'}
                  </span>
                </button>
              </div>
              {restoreMode === 'replace' && (
                <p className="text-[11px] text-amber-300">
                  Mode <strong>Ganti Data Lama</strong> akan mengganti kategori yang ada dari Cloud Firestore (password hash, PIN admin, token Fonnte, dan akun Admin SIKADU aktif tetap dipertahankan).
                </p>
              )}
            </div>
          )}
        </div>
      )}

      {statusMessage && (
        <div
          className={`text-xs flex items-start gap-1.5 ${
            statusMessage.isError ? 'text-rose-400' : 'text-emerald-400'
          }`}
        >
          {!statusMessage.isError && <CheckCircle2 className="w-3.5 h-3.5 shrink-0 mt-0.5" />}
          <span>{statusMessage.text}</span>
        </div>
      )}
    </section>
  );
}
