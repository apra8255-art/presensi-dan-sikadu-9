import { useEffect, useState } from 'react';
import { onAuthStateChanged } from 'firebase/auth';
import {
  CheckCircle2,
  Clock,
  Loader2,
  Play,
  RefreshCw,
} from 'lucide-react';
import { auth } from '../firebase.ts';
import {
  AUTO_BACKUP_INTERVAL_OPTIONS,
  getSavedBackupSheetId,
  type AutoBackupConfig,
  type AutoBackupTargets,
} from '../utils/autoBackup.ts';
import { checkIsCurrentUserAdmin } from '../utils/firestoreSync.ts';
import { getGoogleAccessToken } from '../utils/googleAuth.ts';

interface AutoBackupCardProps {
  config: AutoBackupConfig;
  running: boolean;
  nextRunIso: string | null;
  onToggleEnabled: (enabled: boolean) => void;
  onUpdateConfig: (next: AutoBackupConfig) => void;
  onRunNow: () => void;
}

function formatDateTime(iso: string | null): string {
  if (!iso) return 'Belum pernah dijalankan';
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

export function AutoBackupCard({
  config,
  running,
  nextRunIso,
  onToggleEnabled,
  onUpdateConfig,
  onRunNow,
}: AutoBackupCardProps) {
  const [firestoreReady, setFirestoreReady] = useState(false);
  const [firestoreEmail, setFirestoreEmail] = useState<string>('');
  const [sheetsReady, setSheetsReady] = useState(false);
  const [savedSheetId, setSavedSheetId] = useState<string>('');

  useEffect(() => {
    let active = true;
    const unsubscribe = onAuthStateChanged(auth, (user) => {
      if (!active) return;
      if (!user) {
        setFirestoreReady(false);
        setFirestoreEmail('');
        return;
      }
      setFirestoreEmail(user.email || '');
      void checkIsCurrentUserAdmin().then((allowed) => {
        if (!active) return;
        setFirestoreReady(allowed);
      });
    });

    const syncSheetsStatus = () => {
      setSavedSheetId(getSavedBackupSheetId());
      setSheetsReady(Boolean(getGoogleAccessToken()));
    };
    syncSheetsStatus();
    const timer = window.setInterval(syncSheetsStatus, 4000);

    return () => {
      active = false;
      unsubscribe();
      window.clearInterval(timer);
    };
  }, []);

  const updateTarget = (key: keyof AutoBackupTargets, checked: boolean) => {
    onUpdateConfig({
      ...config,
      targets: {
        ...config.targets,
        [key]: checked,
      },
    });
  };

  const selectedTargetCount =
    (config.targets.firestore ? 1 : 0) +
    (config.targets.googleSheets ? 1 : 0) +
    (config.targets.jsonFile ? 1 : 0);

  return (
    <section
      aria-labelledby="auto-backup-title"
      className={`bg-slate-900 border rounded-2xl p-6 space-y-4 transition-colors ${
        config.enabled ? 'border-amber-500/45' : 'border-slate-800'
      }`}
    >
      <div className="flex flex-col sm:flex-row sm:items-start justify-between gap-4">
        <div className="flex items-start gap-3 min-w-0">
          <Clock
            className={`w-5 h-5 mt-0.5 shrink-0 ${
              config.enabled ? 'text-amber-400' : 'text-slate-400'
            }`}
          />
          <div className="min-w-0">
            <h3
              id="auto-backup-title"
              className="text-base font-bold text-slate-100"
            >
              Backup Otomatis
            </h3>
            <p className="text-xs text-slate-400 mt-0.5 leading-relaxed">
              Aktifkan ceklis di samping untuk mencadangkan data sekolah secara berkala selama dasbor Admin Utama terbuka.
            </p>
          </div>
        </div>

        <label className="inline-flex items-center gap-2.5 px-3.5 py-2 rounded-xl border border-slate-700 bg-slate-950 hover:bg-slate-800/80 cursor-pointer shrink-0 select-none transition-colors">
          <input
            type="checkbox"
            checked={config.enabled}
            onChange={(e) => onToggleEnabled(e.target.checked)}
            className="w-4 h-4 accent-amber-500 cursor-pointer"
          />
          <span
            className={`text-xs font-semibold whitespace-nowrap ${
              config.enabled ? 'text-amber-400' : 'text-slate-300'
            }`}
          >
            {config.enabled ? 'Backup Otomatis Aktif' : 'Aktifkan Backup Otomatis'}
          </span>
        </label>
      </div>

      {config.enabled ? (
        <div className="space-y-4 pt-4 border-t border-slate-800">
          <div className="grid grid-cols-1 lg:grid-cols-12 gap-4">
            {/* Target Checkboxes */}
            <div className="lg:col-span-7 bg-slate-950 border border-slate-800 rounded-xl p-4 space-y-3">
              <div className="text-xs font-semibold text-slate-200">
                Tujuan Backup Otomatis
              </div>

              <div className="divide-y divide-slate-800/80">
                <label className="py-2.5 first:pt-0 flex items-start gap-3 cursor-pointer">
                  <input
                    type="checkbox"
                    checked={config.targets.firestore}
                    onChange={(e) => updateTarget('firestore', e.target.checked)}
                    className="mt-0.5 w-4 h-4 accent-cyan-500 cursor-pointer shrink-0"
                  />
                  <div className="min-w-0">
                    <div className="text-xs font-semibold text-slate-100">
                      Cloud Firestore (Sinkronisasi Aman)
                    </div>
                    <div className="text-[11px] text-slate-400 mt-0.5">
                      {firestoreReady
                        ? `Siap — terhubung sebagai ${firestoreEmail || 'Admin Google'}. Tidak menghapus data lama di Cloud.`
                        : 'Masuk Google Admin pada bagian Cloud Firestore di bawah agar backup otomatis berjalan.'}
                    </div>
                  </div>
                </label>

                <label className="py-2.5 flex items-start gap-3 cursor-pointer">
                  <input
                    type="checkbox"
                    checked={config.targets.googleSheets}
                    onChange={(e) => updateTarget('googleSheets', e.target.checked)}
                    className="mt-0.5 w-4 h-4 accent-emerald-500 cursor-pointer shrink-0"
                  />
                  <div className="min-w-0">
                    <div className="text-xs font-semibold text-slate-100">
                      Google Sheets (Spreadsheet Terhubung)
                    </div>
                    <div className="text-[11px] text-slate-400 mt-0.5">
                      {sheetsReady && savedSheetId
                        ? `Siap memperbarui ID ${savedSheetId.slice(0, 18)}...`
                        : !sheetsReady
                          ? 'Hubungkan akun Google di bagian Google Sheets di bawah pada sesi ini.'
                          : 'Simpan atau masukkan link/ID spreadsheet terlebih dahulu di bagian Google Sheets.'}
                    </div>
                  </div>
                </label>

                <label className="py-2.5 last:pb-0 flex items-start gap-3 cursor-pointer">
                  <input
                    type="checkbox"
                    checked={config.targets.jsonFile}
                    onChange={(e) => updateTarget('jsonFile', e.target.checked)}
                    className="mt-0.5 w-4 h-4 accent-amber-500 cursor-pointer shrink-0"
                  />
                  <div className="min-w-0">
                    <div className="text-xs font-semibold text-slate-100">
                      Unduh File JSON Lokal (.json)
                    </div>
                    <div className="text-[11px] text-slate-400 mt-0.5">
                      Mengunduh salinan backup lengkap (termasuk logo sekolah) otomatis ke perangkat sesuai jadwal.
                    </div>
                  </div>
                </label>
              </div>
            </div>

            {/* Schedule & Immediate Trigger */}
            <div className="lg:col-span-5 bg-slate-950 border border-slate-800 rounded-xl p-4 space-y-4 flex flex-col justify-between">
              <div className="space-y-3">
                <div>
                  <label
                    htmlFor="auto-backup-interval"
                    className="block text-xs font-semibold text-slate-200 mb-1.5"
                  >
                    Interval Backup
                  </label>
                  <select
                    id="auto-backup-interval"
                    value={config.intervalMinutes}
                    onChange={(e) =>
                      onUpdateConfig({
                        ...config,
                        intervalMinutes: Number(e.target.value),
                      })
                    }
                    className="w-full bg-slate-900 border border-slate-700 rounded-lg px-3 py-2 text-xs text-slate-100 focus:outline-none focus:border-amber-500"
                  >
                    {AUTO_BACKUP_INTERVAL_OPTIONS.map((opt) => (
                      <option key={opt.value} value={opt.value}>
                        {opt.label}
                      </option>
                    ))}
                  </select>
                </div>

                <label className="flex items-start gap-2.5 text-[11px] text-slate-300 cursor-pointer">
                  <input
                    type="checkbox"
                    checked={config.runOnEnable}
                    onChange={(e) =>
                      onUpdateConfig({
                        ...config,
                        runOnEnable: e.target.checked,
                      })
                    }
                    className="mt-0.5 w-3.5 h-3.5 accent-amber-500 cursor-pointer shrink-0"
                  />
                  <span>Jalankan 1x backup segera saat ceklis diaktifkan</span>
                </label>
              </div>

              <button
                type="button"
                disabled={running || selectedTargetCount === 0}
                onClick={onRunNow}
                className="w-full py-2.5 px-4 rounded-xl bg-amber-600 hover:bg-amber-500 disabled:opacity-50 text-white text-xs font-bold flex items-center justify-center gap-2 cursor-pointer transition-colors"
              >
                {running ? (
                  <Loader2 className="w-3.5 h-3.5 animate-spin" />
                ) : (
                  <Play className="w-3.5 h-3.5" />
                )}
                <span>{running ? 'Menjalankan Backup...' : 'Backup Sekarang'}</span>
              </button>
            </div>
          </div>

          {/* Schedule Status Strip */}
          <div className="bg-slate-950/70 border border-slate-800/80 rounded-xl px-4 py-3 flex flex-wrap items-center justify-between gap-x-6 gap-y-2 text-[11px] text-slate-400">
            <div className="flex flex-wrap items-center gap-x-5 gap-y-1">
              <span className="inline-flex items-center gap-1.5">
                <RefreshCw className={`w-3 h-3 text-amber-400 ${running ? 'animate-spin' : ''}`} />
                Terakhir:{' '}
                <strong className="text-slate-200 font-mono tabular-nums">
                  {formatDateTime(config.lastRunIso)}
                </strong>
              </span>
              <span>
                Berikutnya:{' '}
                <strong className="text-slate-200 font-mono tabular-nums">
                  {formatDateTime(nextRunIso)}
                </strong>
              </span>
            </div>
            <span className="text-slate-500">
              Tetap aktif meski berpindah menu di Admin Utama
            </span>
          </div>

          {selectedTargetCount === 0 && (
            <p className="text-xs text-amber-300">
              Pilih minimal satu tujuan backup di atas agar jadwal dapat berjalan.
            </p>
          )}
        </div>
      ) : (
        config.lastRunIso && (
          <div className="pt-3 border-t border-slate-800/80 text-[11px] text-slate-500">
            Backup otomatis terakhir:{' '}
            <span className="font-mono tabular-nums text-slate-400">
              {formatDateTime(config.lastRunIso)}
            </span>
          </div>
        )
      )}

      {config.lastStatusText && (
        <div
          className={`text-xs flex items-start gap-1.5 ${
            config.lastIsError ? 'text-rose-400' : 'text-emerald-400'
          }`}
        >
          {!config.lastIsError && (
            <CheckCircle2 className="w-3.5 h-3.5 shrink-0 mt-0.5" />
          )}
          <span>{config.lastStatusText}</span>
        </div>
      )}
    </section>
  );
}
