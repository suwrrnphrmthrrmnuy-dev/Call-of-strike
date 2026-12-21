# คู่มือทำเกม Valstrike FPS ออนไลน์และ Build เป็น APK (ตั้งแต่ต้นจนจบ)

ในชุดไฟล์นี้มีครบทั้ง **เซิร์ฟเวอร์ออนไลน์ (`server/`)**, **ตัวเกมที่รองรับออนไลน์แล้ว (`www/index.html`)** และ **ตั้งค่า Capacitor (`capacitor.config.json`)**

---

## ขั้นตอนที่ 1: ติดตั้งเครื่องมือบนคอมพิวเตอร์
1. ติดตั้ง **Node.js (LTS)** จาก https://nodejs.org
2. ติดตั้ง **Android Studio** จาก https://developer.android.com/studio (ใช้ Build ไฟล์ `.apk`)

---

## ขั้นตอนที่ 2: อัปโหลดเซิร์ฟเวอร์ออนไลน์ขึ้น Render (ฟรี)
1. นำโฟลเดอร์ `server/` (`server.js` และ `package.json`) อัปโหลดขึ้น **GitHub Repository** ใหม่
2. เข้าเว็บ https://render.com → สมัคร/ล็อกอิน → กด **New +** → **Web Service**
3. เลือก Repo ที่อัปโหลดไว้ ตั้งค่า:
   - **Environment:** `Node`
   - **Build Command:** `npm install`
   - **Start Command:** `npm start`
   - **Instance Type:** `Free`
4. กด **Create Web Service** รอจนขึ้นสถานะ `Live`
5. คุณจะได้ลิงก์เว็บ เช่น `https://valstrike-server.onrender.com`
   - เวลาใส่ในเกม ให้เปลี่ยน `https://` เป็น **`wss://`**
   - ตัวอย่าง: **`wss://valstrike-server.onrender.com`**

*(หมายเหตุ: ถ้าต้องการทดสอบในวง Wi-Fi เดียวกันก่อน เปิด Terminal ในโฟลเดอร์ `server/` แล้วรัน `npm install` และ `npm start`)*

---

## ขั้นตอนที่ 3: สร้างโปรเจกต์ Android และ Build APK ด้วย Capacitor
1. เปิด Terminal ในโฟลเดอร์หลักของชุดไฟล์นี้ (ที่มี `capacitor.config.json` และ `www/`)
2. รันคำสั่งทีละบรรทัด:
   ```bash
   npm init -y
   npm install @capacitor/core @capacitor/cli @capacitor/android
   npx cap add android
   ```
3. เปิดไฟล์ `android/app/src/main/AndroidManifest.xml` และตรวจสอบให้มี:
   - ภายใน `<manifest>`:
     ```xml
     <uses-permission android:name="android.permission.INTERNET" />
     ```
   - ภายใน `<activity ...>`:
     ```xml
     android:screenOrientation="sensorLandscape"
     android:hardwareAccelerated="true"
     ```
4. ซิงก์ไฟล์และเปิด Android Studio:
   ```bash
   npx cap sync android
   npx cap open android
   ```
5. ใน Android Studio รอ Gradle โหลดเสร็จ แล้วกดเมนู:
   **Build → Build Bundle(s) / APK(s) → Build APK(s)**
6. นำไฟล์ `app-debug.apk` ที่ได้ (อยู่ใน `android/app/build/outputs/apk/debug/`) ไปติดตั้งบนมือถือ Android ได้เลย!

---

## ขั้นตอนที่ 4: วิธีเข้าเล่นออนไลน์กับเพื่อน
1. เปิดเกม → กดปุ่ม **ONLINE** บนเมนูหรือมุมบนจอ
2. ใส่ **ชื่อผู้เล่น** และลิงก์เซิร์ฟเวอร์ **`wss://...`** (ระบบจะจำไว้ให้ ไม่ต้องพิมพ์ใหม่)
3. คนแรกกด **สร้างห้อง** → จะได้รหัสห้อง 4 ตัว (เช่น `AB7K`) ส่งให้เพื่อน
4. เพื่อนใส่รหัสห้องเดียวกันแล้วกด **เข้าห้อง** → ยิงกันในลานตู้คอนเทนเนอร์ได้เลย!
5. ถ้าไม่ได้เชื่อมต่อห้องออนไลน์ ระบบจะยังเล่นโหมดซ้อมยิงบอทแบบออฟไลน์ได้ตามปกติ

> หมายเหตุ: ตัวเกม `www/index.html` ปัจจุบันรวมโมเดลไว้ในไฟล์เดียว (~31 MB) เพื่อลดปัญหาโหลดไฟล์ไม่ติดบน Android WebView
