# Cakupan Keamanan Dependency — SYNTXRR STREAM

Status keseluruhan: **INCOMPLETE / BELUM LENGKAP.**

Dokumen ini mencatat apa yang benar-benar diperiksa, apa yang belum tercakup, dan prasyarat untuk
melengkapinya. Jangan pernah menyebut hasil ini sebagai "scan bersih" atau "dependency aman".

Diperbarui pada branch `appjet` pada commit `7011f45` (setelah perbaikan kontinuitas data Floating HUD).

Bagian 7 menambahkan bukti revisi 25 di branch `appjet-v2`: pemindaian npm terbaru dan verifikasi
advisory langsung terhadap koordinat Maven yang di-pin.

## 1. Yang sudah diperiksa (npm / JavaScript)

| Item | Nilai |
|---|---|
| Scanner | OSV-Scanner 2.7.0 (dikelola AppJet, policy `workspace-dependencies-v1`) |
| Sumber data | `package.json` + `bun.lock` |
| Paket diperiksa | 353 |
| Temuan | 0 (0 blocking) |
| Status | `incomplete` |
| Job bukti terakhir | `98c0fc9328fb75ab7d52f19538683c9f` (revisi 11; status tetap `incomplete`) |

`package.json` dan `bun.lock` terakhir berubah pada commit `c7d0622` (nama paket menjadi
`syntxrr-stream`, versi `1.0.0`; `bun.lock` ikut menyesuaikan satu baris), dan tidak berubah sampai
`7011f45`. Pemindaian di atas berjalan terhadap manifest saat ini: `esbuild` tetap `^0.28.0` di
`package.json` dan ter-resolve `0.28.2` di `bun.lock`, sehingga `bun install --frozen-lockfile`
konsisten dan bukti npm di atas berlaku untuk kode saat ini.

Catatan penting: pemindaian terakhir dijalankan ulang sekali setelah pekerjaan Floating HUD dan
menghasilkan cakupan yang identik (353 paket npm, 0 temuan, tetap `incomplete`). Karena file
dependency tidak berubah, scan berikutnya tidak boleh diulang tanpa perubahan `package.json` atau
`bun.lock`; mengulang perintah yang sama tidak akan mengubah status menjadi lengkap.

## 2. Yang belum tercakup — dan penyebabnya

Build Android memakai Gradle, bukan lockfile npm. Graph dependency Maven/Gradle (termasuk classpath
plugin AGP) tidak dapat di-resolve oleh scanner yang tersedia di sandbox ini:

- `osv-scanner` tidak ada di PATH sandbox; scanner berjalan di sisi layanan AppJet.
- `ANDROID_HOME` dan `ANDROID_SDK_ROOT` tidak diset, dan tidak ada direktori Android SDK.
- Tanpa Android SDK, plugin `com.android.application` tidak dapat dikonfigurasi, sehingga Gradle
  tidak dapat menyerahkan resolusi dependency ke scanner.

Karena itu status `incomplete` adalah hasil yang benar, bukan kegagalan sementara yang bisa
diselesaikan dengan mengulang perintah yang sama.

Kemampuan yang tidak tersedia di lingkungan ini, dinyatakan eksplisit:

1. **Tidak ada Android SDK** (`ANDROID_HOME` / `ANDROID_SDK_ROOT` kosong) sehingga graph Gradle/Maven
   tidak dapat di-resolve dari workspace.
2. **Tidak ada akses API/token GitHub** di workspace, sehingga hasil Dependency Graph dan Dependabot
   alerts (ekosistem Maven) tidak dapat dibaca dari sini. Bukti: `gh` tersedia di `/usr/bin/gh`
   tetapi `gh auth status` melaporkan "not logged into any GitHub hosts", dan `gh api .../dependabot/alerts`
   meminta autentikasi. Pencarian kredensial tidak diizinkan.

Keduanya prasyarat eksternal di luar repository, bukan cacat kode aplikasi.

## 3. Audit classpath build (manual, sebelumnya)

Resolusi classpath plugin dilakukan tanpa Android SDK lewat proyek `/tmp` dan task `printCp`:

- Runtime transitif: 64 modul → **0 advisory**.
- Classpath plugin build: 182 modul → **12 modul / 49 advisory**:
  guava 33.3.1-jre, netty 4.1.110.Final (codec/http/common/handler), commons-compress 1.21,
  jose4j 0.9.5, bouncycastle 1.79, jdom2 2.0.6.
- Seluruh temuan tersebut bersifat **build-time**: dipakai AGP/bundletool saat build dan
  **tidak dipaketkan ke APK**, sehingga tidak menambah permukaan serangan aplikasi yang dikirim ke
  pengguna.

Keterbatasan: hasil ini statis dan tidak diperbarui otomatis. Setiap kenaikan versi AGP atau Gradle
wajib mengulang resolusi ini.

### 3.1 Verifikasi ulang setelah pin (commit `68f170b`)

Pin pada `android/build.gradle` diuji ulang dengan probe resolusi Gradle 8.14.3 di `/tmp/mavenprobe`
(di luar repository). Probe memakai aturan `resolutionStrategy.eachDependency` yang sama dan
meresolve `buildscript.configurations.classpath` berisi:
`com.android.tools.build:gradle:8.13.0`,
`com.android.tools.utp:android-test-plugin-result-listener-gradle:31.13.0`, dan
`com.android.tools.utp:android-test-plugin-host-emulator-control:31.13.0`.

Hasil `gradle printPinned` (135 artefak ter-resolve):

| Koordinat | Versi ter-resolve | Target patched |
|---|---|---|
| `org.jdom:jdom2` | `2.0.6.1` | tercapai |
| `org.bouncycastle:bcprov-jdk18on` | `1.85` | tercapai |
| `io.netty:netty-handler` | `4.1.137.Final` | tercapai |
| `io.netty:netty-codec-http` | `4.1.137.Final` | tercapai |

Batas bukti ini — jangan dilebih-lebihkan:

- Probe mereplikasi aturan pin pada graph yang sama (AGP + dua artefak UTP), **bukan** menjalankan
  build proyek `:app`; konfigurasi proyek Android tetap membutuhkan Android SDK yang tidak tersedia.
- Ini membuktikan versi yang **dipilih** pada classpath plugin, bukan bahwa Dependabot alerts
  #14/#36/#49/#50 sudah tertutup. Penutupan alert hanya terbukti setelah GitHub memindai ulang
  dependency graph.
- Probe dijalankan online (unduhan dari `google()`/`mavenCentral()`), sehingga tidak dapat diulang
  saat offline; hasilnya tidak disimpan sebagai artefak di repository.
- Probe hanya mencakup classpath plugin. Konfigurasi `androidTestUtil` pada proyek nyata memakai
  aturan pin yang identik di blok `allprojects`, tetapi tidak dapat di-resolve tanpa Android SDK.

## 4. Kontrol pengganti yang sudah aktif

`.github/workflows/android.yml` memiliki job `dependency-submission`
(`gradle/actions/dependency-submission@v6`, `build-root-directory: android`,
`dependency-graph: generate-and-submit`). Jalur ini menjaga graph Maven tetap mutakhir tanpa
menambahkan scanner eksternal atau secret baru.

Status terverifikasi pemilik (2026-11-11): GitHub Dependency Graph mendeteksi dependency **npm dan
Maven**, Dependabot alerts aktif, dan kedua job (`build` + `dependency-submission`) hijau. Artinya
graph Maven untuk proyek Android sudah tersedia di GitHub dan advisory Gradle terbaca di sana.

Yang tidak dapat dilakukan dari sandbox ini hanyalah **membaca hasilnya**: tidak ada token GitHub
maupun izin API di workspace, dan pencarian kredensial tidak diizinkan. Karena itu laporan dari sini
tidak boleh mengutip angka advisory Maven seolah-olah baru diverifikasi.

## 5. Prasyarat yang tersisa

1. ~~Jalankan job `dependency-submission` pada branch `appjet` via `workflow_dispatch`~~ —
   **sudah terpenuhi** (pemilik mengonfirmasi kedua job hijau dan graph Maven terdeteksi).
2. Masih perlu dilakukan pemilik di UI GitHub: buka **Security → Dependabot alerts**, filter
   ekosistem **Maven**, lalu prioritaskan temuan high/critical pada library yang benar-benar masuk
   APK (AndroidX/Capacitor). Temuan pada classpath plugin (guava, netty, commons-compress, jose4j,
   bouncycastle, jdom2) bersifat build-time dan tidak dikirim ke pengguna.
3. Jika ada temuan runtime: naikkan versi AGP/Gradle atau tambahkan constraint, lalu jalankan ulang
   `bun run build` dan build APK di CI.
4. Scanner sandbox **tidak akan pernah** melaporkan status lengkap untuk proyek ini selama Android
   SDK tidak tersedia. Itu batasan alat, bukan indikasi bahaya dan bukan bukti kebersihan.
5. Pin `android/build.gradle` sudah terbukti memilih versi patched pada classpath plugin
   (lihat 3.1). Yang masih belum dapat dibuktikan dari workspace ini: konfigurasi penuh proyek
   `:app` (butuh Android SDK) dan penutupan alert di GitHub (butuh akses Dependabot).

## 6. Aturan pelaporan

- Jangan menyatakan "dependency aman" selama status masih `incomplete`.
- Selalu sebutkan cakupan secara eksplisit: npm 353 paket (0 temuan) + Maven/Gradle belum
  diverifikasi oleh scanner.
- Scan hanya mencakup paket yang dilaporkan dan snapshot advisory pada saat pemindaian; itu bukan
  bukti keamanan seluruh aplikasi.

## 7. Revisi 25 (`appjet-v2`) — bukti pin Bouncy Castle dan celah yang tersisa

### 7.1 Hasil pemindaian npm terbaru

| Item | Nilai |
|---|---|
| Scanner | OSV-Scanner 2.7.0 (policy `workspace-dependencies-v1`) |
| Paket diperiksa | 357 |
| Temuan | 0 (0 blocking, 0 high/critical) |
| Status | `incomplete` |
| Bukti | job `71782835d8cb3958fcd636f129a40794`, revisi 19, `package.json`/`bun.lock` tidak berubah |

Status tetap `incomplete` karena satu-satunya penyebabnya adalah cakupan Maven/Gradle, bukan temuan
npm. Mengulang perintah yang sama tidak akan mengubah status.

### 7.2 Kemampuan yang benar-benar tidak tersedia (bukan sekadar belum dicoba)

Diperiksa langsung di workspace pada revisi 25:

1. `ANDROID_HOME` dan `ANDROID_SDK_ROOT` kosong, dan tidak ada direktori Android SDK.
2. Tidak ada binary `gradle` di PATH dan tidak ada cache `~/.gradle`.
3. `android/gradlew` + `android/gradle/wrapper/gradle-wrapper.properties` ada, tetapi menjalankan
   `:app` tetap memerlukan Android SDK untuk mengonfigurasi `com.android.application`.
4. Scanner layanan hanya membaca file dependency ter-resolve; `android/build.gradle` dan
   `android/app/build.gradle` bukan file ter-resolve, sehingga keduanya dilaporkan sebagai
   "No resolved dependency file".
5. Menambahkan lockfile Gradle berarti mengubah konfigurasi build, yang dilarang oleh brief revisi
   ini, jadi tidak dilakukan.

Konsekuensi: graf Maven transitif penuh (termasuk transitive `com.github.pedroSG94.RootEncoder`,
AndroidX/Capacitor, dan `androidTestUtil`) **tidak diverifikasi oleh scanner** pada revisi ini.

### 7.3 Verifikasi advisory langsung pada koordinat yang di-pin

Satu permintaan `POST https://api.osv.dev/v1/querybatch` (Maven, snapshot saat query) untuk
koordinat yang benar-benar di-force/dipakai build:

| Koordinat | Versi | Advisory |
|---|---|---|
| `org.bouncycastle:bcprov-jdk15to18` | 1.85 | 0 |
| `org.bouncycastle:bctls-jdk15to18` | 1.85 | 0 |
| `org.bouncycastle:bcpkix-jdk15to18` | 1.85 | 0 |
| `org.bouncycastle:bcprov-jdk18on` | 1.85 | 0 |
| `org.bouncycastle:bcpkix-jdk18on` | 1.85 | 0 |
| `org.bouncycastle:bcutil-jdk18on` | 1.85 | 0 |
| `org.jdom:jdom2` | 2.0.6.1 | 0 |
| `io.netty:netty-handler` | 4.1.137.Final | 0 |
| `org.bouncycastle:bcprov-jdk18on` (pembanding, versi lama) | 1.79 | 5: `GHSA-574f-3g2m-x479`, `GHSA-9pwp-9qqc-pr26`, `GHSA-c3fc-8qff-9hwx`, `GHSA-p93r-85wp-75v3`, `GHSA-qp49-qgx5-5m26` |

Kesimpulan yang boleh diklaim: pin 1.85 **terjustifikasi** — versi yang ditarik transitif (1.79)
tercatat memiliki 5 advisory pada snapshot OSV, sedangkan seluruh artefak 1.85 yang di-force tidak
memiliki advisory pada snapshot yang sama. `android/app/build.gradle` juga mencatat dua advisory
(`GHSA-9pwp-9qqc-pr26`, `GHSA-qp49-qgx5-5m26`) yang cocok dengan hasil ini.

Batas bukti ini — jangan dilebih-lebihkan:

- Ini bukti **tingkat versi** untuk koordinat yang di-query, bukan hasil resolusi graf Gradle.
- Snapshot OSV bersifat point-in-time; advisory baru setelah query tidak tercakup.
- Ini tidak membuktikan alert Dependabot sudah tertutup; penutupan hanya terbukti setelah GitHub
  memindai ulang dependency graph.
- Artifact `com.github.pedroSG94.RootEncoder:library` tidak di-query ulang pada revisi ini; versi
  `2.8.1` tetap seperti yang dideklarasikan, dan transitifnya termasuk yang belum terverifikasi.

### 7.4 Prasyarat untuk melengkapi

1. Build/resolusi Gradle di lingkungan dengan Android SDK, lalu submit graph Maven (job
   `dependency-submission` di CI sudah ada) agar scanner/Dependabot memindai graf nyata.
2. Akses baca ke Dependabot alerts (token GitHub) untuk mengutip status alert Maven secara langsung.
3. Setelah kedua hal di atas, ulangi pemindaian dan ganti status `incomplete` hanya bila cakupan
   Maven benar-benar terbaca.
