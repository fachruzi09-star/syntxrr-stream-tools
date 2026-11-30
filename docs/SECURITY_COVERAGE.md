# Cakupan Keamanan Dependency — SYNTXRR STREAM

Status keseluruhan: **INCOMPLETE / BELUM LENGKAP.**

Dokumen ini mencatat apa yang benar-benar diperiksa, apa yang belum tercakup, dan prasyarat untuk
melengkapinya. Jangan pernah menyebut hasil ini sebagai "scan bersih" atau "dependency aman".

Diperbarui pada branch `appjet` pada commit `7011f45` (setelah perbaikan kontinuitas data Floating HUD).

Bagian 7 menambahkan bukti revisi 25 di branch `appjet-v2`: pemindaian npm terbaru dan verifikasi
advisory langsung terhadap koordinat Maven yang di-pin. Bagian 7.8 menambahkan bukti revisi 26
(pemindaian npm ulang tanpa perubahan file dependency) dan menyatakan ulang celah cakupan Maven
beserta kapabilitas yang tidak tersedia.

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

### 7.4 Dependency langsung yang dideklarasikan (bukti tingkat versi, revisi 21)

Satu `POST https://api.osv.dev/v1/querybatch` (Maven) untuk seluruh koordinat yang benar-benar
dideklarasikan di `android/app/build.gradle`, `android/variables.gradle`, dan `android/build.gradle`:

| Koordinat | Versi | Advisory |
|---|---|---|
| `androidx.appcompat:appcompat` | 1.7.1 | 0 |
| `androidx.coordinatorlayout:coordinatorlayout` | 1.3.0 | 0 |
| `androidx.core:core-splashscreen` | 1.2.0 | 0 |
| `androidx.core:core` | 1.17.0 | 0 |
| `androidx.activity:activity` | 1.11.0 | 0 |
| `androidx.fragment:fragment` | 1.8.9 | 0 |
| `androidx.webkit:webkit` | 1.14.0 | 0 |
| `com.github.pedroSG94.RootEncoder:library` | 2.8.1 | 0 |
| `junit:junit` | 4.13.2 | 0 |
| `org.json:json` | 20240303 | **1: `GHSA-ghc9-756g-vrcv`** |
| `androidx.test.ext:junit` | 1.3.0 | 0 |
| `androidx.test.espresso:espresso-core` | 3.7.0 | 0 |
| `com.android.tools.build:gradle` | 8.13.0 | 0 |
| `com.google.gms:google-services` | 4.4.4 | 0 |
| `org.apache.cordova:framework` | 14.0.1 | 0 |

### 7.5 Temuan terbuka: `org.json:json` 20240303

- Advisory `GHSA-ghc9-756g-vrcv` / `CVE-2026-59171` — "JSONTokener Has Unbounded Numeric String
  Resource-Exhaustion DoS", `CVSS:3.1/AV:N/AC:H/PR:N/UI:N/S:U/C:N/I:N/A:H` (dampak ketersediaan tinggi).
- Versi fixed menurut OSV: `20260719`.
- Deklarasi di `android/app/build.gradle`: `testImplementation 'org.json:json:20240303'` — **scope test
  saja**, tidak dipaketkan ke APK; kode runtime memakai `org.json` dari framework Android.
- **Tidak diubah pada revisi ini.** Alasan: brief melarang perubahan dependency kecuali benar-benar
  diperlukan, dan versi baru tidak dapat diverifikasi di sini karena kompilasi/tes Android tidak
  tersedia. Rekomendasi konkret: naikkan ke `20260719` pada perubahan berikutnya yang dapat
  diverifikasi di CI.

### 7.6 Kemampuan eksternal yang tetap tidak tersedia (diperiksa langsung, revisi 21)

1. Tidak ada Android SDK (`ANDROID_HOME`/`ANDROID_SDK_ROOT` kosong), tidak ada binary/distribusi
   `gradle`, dan tidak ada cache `~/.gradle` → graf Gradle tidak dapat di-resolve di sandbox.
2. Tidak ada jalur terautentikasi ke GitHub: `gh auth status` melaporkan belum login, dan
   `GITHUB_TOKEN`, `GH_TOKEN`, `GITHUB_PAT`, `DEPENDENCY_GRAPH_TOKEN` tidak ada di environment.
   Toolset GitHub platform hanya menyediakan operasi branch/PR/refresh token, bukan endpoint
   Dependency Graph/SBOM.
3. Rekonstruksi graf lewat Maven di `/tmp` dicoba dan gagal: `androidx.test.ext:junit`,
   `espresso-core`, dan `androidx.lifecycle:*` hanya tersedia sebagai AAR/version-range yang tidak
   diterima resolusi Maven, dan `RootEncoder` dari JitPack tidak terambil. Hasilnya **tidak dipakai
   sebagai bukti**.

Konsekuensi yang harus dinyatakan apa adanya: graf transitif penuh (termasuk transitif RootEncoder,
Capacitor/AndroidX, dan `androidTestUtil`) dan status alert Dependabot **belum terbukti**. Status
keseluruhan tetap `incomplete`, bukan "aman".

### 7.8 Revisi 26 (`appjet-v2`) — bukti pemindaian terbaru dan celah yang tetap terbuka

| Item | Nilai |
|---|---|
| Scanner | OSV-Scanner 2.7.0 (policy `workspace-dependencies-v1`) |
| Paket diperiksa | 357 (ekosistem npm) |
| Temuan | 0 (0 blocking, 0 high/critical) |
| Status | `incomplete` |
| Bukti | check `b711a6fc`, revisi 17, `package.json`/`bun.lock` tidak berubah sejak revisi 19 |

Peringatan yang dilaporkan scanner, apa adanya:

- `No resolved dependency file for android/app/build.gradle.`
- `No resolved dependency file for android/build.gradle.`

Artinya: nol temuan di atas hanya berlaku untuk 357 paket npm. Graf Maven/Gradle **tidak diperiksa**
pada revisi 26, sehingga status `incomplete` tetap benar dan hasil ini tidak boleh disebut "scan bersih".

Kapabilitas yang hilang (dinyatakan eksplisit, bukan sekadar belum dicoba):

1. **Resolusi graf Gradle.** Tidak ada Android SDK (`ANDROID_HOME`/`ANDROID_SDK_ROOT` kosong), tidak ada
   binary/distribusi `gradle`, dan tidak ada cache `~/.gradle`, sehingga `com.android.application`
   tidak dapat dikonfigurasi dan scanner tidak pernah menerima graph Maven ter-resolve.
2. **Pembacaan hasil Dependency Graph/Dependabot.** Tidak ada jalur terautentikasi GitHub di workspace
   (`gh auth status` belum login; tidak ada token dependency graph), sehingga status alert Maven tidak
   dapat dikutip dari sini. Pencarian kredensial tidak diizinkan.
3. **Rekonstruksi graf lewat Maven.** Sudah dicoba dan gagal (AAR/version-range AndroidX, `RootEncoder`
   dari JitPack); hasilnya tidak dipakai sebagai bukti.

Yang **boleh** diklaim dari revisi 26: 357 paket npm diperiksa dengan 0 temuan, dan seluruh 15
koordinat Maven yang dideklarasikan pernah diverifikasi tingkat versi (7.4), dengan satu temuan
terbuka `org.json:json` 20240303 (`GHSA-ghc9-756g-vrcv`, fixed `20260719`, scope `testImplementation`).

Prasyarat eksternal untuk menutup celah ini: jalankan job `dependency-submission` (sudah ada di
`.github/workflows/android.yml`) di lingkungan ber-SDK, lalu teruskan hasil scan/alert Maven ke sini.
Mengubah workflow atau menambah lockfile Gradle tidak dilakukan karena dilarang oleh brief revisi ini.

### 7.7 Prasyarat untuk melengkapi

1. Build/resolusi Gradle di lingkungan dengan Android SDK, lalu submit graph Maven (job
   `dependency-submission` di `.github/workflows/android.yml` sudah ada) agar scanner/Dependabot
   memindai graf nyata.
2. Akses baca ke Dependabot alerts (token GitHub) untuk mengutip status alert Maven secara langsung.
3. Setelah kedua hal di atas, ulangi pemindaian dan ganti status `incomplete` hanya bila cakupan
   Maven benar-benar terbaca.
4. Naikkan `org.json:json` ke `20260719` bersamaan dengan itu, agar temuan 7.5 tertutup dengan
   verifikasi CI yang nyata.

### 7.9 Mode B engine finalization (`appjet-v2`) — bukti scan terbaru dan status celah

| Item | Nilai |
|---|---|
| Scanner | OSV-Scanner 2.7.0 (policy `workspace-dependencies-v1`) |
| Paket diperiksa | 357 (ekosistem npm) |
| Temuan | 0 (0 blocking, 0 high/critical) |
| Status | `incomplete` |
| Bukti | job `4c3ab2074cb30d8f03223637def60206`, revisi 3 |

Peringatan yang dilaporkan scanner, apa adanya:

- `No resolved dependency file for android/app/build.gradle.`
- `No resolved dependency file for android/build.gradle.`

Revisi Mode B hanya menyentuh Java native (`ModeBStartRequestPolicy.java`, `ModeBStreamService.java`)
dan satu tes Java. Tidak ada `package.json`, lockfile, `build.gradle`, atau workflow yang berubah,
sehingga cakupan scan tidak berubah dan pemindaian **tidak** diulang. Analisis kapabilitas yang
hilang tidak berubah dari 7.6 dan prasyarat penutupnya tidak berubah dari 7.7.

Satu bukti tambahan yang baru diverifikasi: `maven-metadata.xml` resmi `org/json/json` di
`repo1.maven.org` mencantumkan versi `20260719` **dan** `20260814`. Artinya versi fixed untuk
`GHSA-ghc9-756g-vrcv` (7.5) benar-benar sudah dipublikasikan dan dapat diambil build, sehingga
langkah 4 di atas bersifat konkret dan dapat dijalankan. Batas bukti: ini bukti **ketersediaan
artefak**, bukan bukti kompatibilitas build maupun bukti bahwa alert Dependabot sudah tertutup.

Status keseluruhan dokumen ini tetap **INCOMPLETE**. Hasil npm di atas tidak boleh disebut
"scan bersih".
