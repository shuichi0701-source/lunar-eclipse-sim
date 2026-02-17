/**
 * 皆既月食シミュレーター
 * 2026年3月3日 — Canvas-based planetarium-style simulation
 * Real star positions with sidereal rotation
 */

// === Eclipse Phase Data (JST = UTC+9) ===
const ECLIPSE_PHASES = [
    { id: 'penumbral-start', label: '半影食の始まり', jstHour: 17, jstMin: 44 },
    { id: 'partial-start', label: '部分食の始まり', jstHour: 18, jstMin: 50 },
    { id: 'total-start', label: '皆既食の始まり', jstHour: 20, jstMin: 4 },
    { id: 'maximum', label: '食の最大', jstHour: 20, jstMin: 34 },
    { id: 'total-end', label: '皆既食の終わり', jstHour: 21, jstMin: 3 },
    { id: 'partial-end', label: '部分食の終わり', jstHour: 22, jstMin: 17 },
    { id: 'penumbral-end', label: '半影食の終わり', jstHour: 23, jstMin: 23 },
];

function phaseToMinutes(p) { return p.jstHour * 60 + p.jstMin; }
const PHASE_MINUTES = ECLIPSE_PHASES.map(phaseToMinutes);

// Speed presets
const SPEED_PRESETS = [1, 10, 60, 300, 1000];

// Observer location: Tokyo
const OBSERVER_LAT = 35.68;  // degrees N
const OBSERVER_LON = 139.77; // degrees E

// Degree/radian conversions
const DEG2RAD = Math.PI / 180;
const RAD2DEG = 180 / Math.PI;

// === State ===
const state = {
    playing: false,
    speedIndex: 2,
    simDate: new Date(2026, 2, 3, 17, 44, 0),
    viewMode: 'orbit',
    lastTimestamp: null,
    // Pre-computed star screen positions (updated each frame in sky view)
    visibleStars: [],
};

// === DOM References ===
const canvas = document.getElementById('eclipse-canvas');
const ctx = canvas.getContext('2d');
const btnPlay = document.getElementById('btn-play');
const btnReset = document.getElementById('btn-reset');
const btnStep = document.getElementById('btn-step');
const dateInput = document.getElementById('date-input');
const timeInput = document.getElementById('time-input');
const speedSlider = document.getElementById('speed-slider');
const speedLabel = document.getElementById('speed-label');
const simTimeDisplay = document.getElementById('sim-time-display');
const phaseLabel = document.getElementById('current-phase-label');
const btnViewOrbit = document.getElementById('btn-view-orbit');
const btnViewSky = document.getElementById('btn-view-sky');

// =============================================================
// Astronomical Coordinate Transformations
// =============================================================

/**
 * Compute Julian Date from a JS Date (interpreted as local JST = UTC+9)
 */
function dateToJD(d) {
    // Convert JST to UTC
    const utcYear = d.getFullYear();
    const utcMonth = d.getMonth() + 1;
    const utcDay = d.getDate();
    const utcHour = d.getHours() - 9; // JST → UTC
    const utcMin = d.getMinutes();
    const utcSec = d.getSeconds();

    let y = utcYear;
    let m = utcMonth;
    if (m <= 2) { y -= 1; m += 12; }

    const A = Math.floor(y / 100);
    const B = 2 - A + Math.floor(A / 4);
    const dayFrac = (utcHour + utcMin / 60 + utcSec / 3600) / 24;

    return Math.floor(365.25 * (y + 4716)) +
        Math.floor(30.6001 * (m + 1)) +
        utcDay + dayFrac + B - 1524.5;
}

/**
 * Greenwich Mean Sidereal Time (GMST) in degrees from Julian Date
 */
function gmstDeg(jd) {
    const T = (jd - 2451545.0) / 36525.0;
    let gmst = 280.46061837
        + 360.98564736629 * (jd - 2451545.0)
        + 0.000387933 * T * T
        - T * T * T / 38710000.0;
    gmst = ((gmst % 360) + 360) % 360;
    return gmst;
}

/**
 * Local Sidereal Time in degrees
 */
function lstDeg(jd, lonDeg) {
    return (gmstDeg(jd) + lonDeg) % 360;
}

/**
 * Convert equatorial (RA, Dec) to horizontal (Alt, Az)
 * All in degrees, returns { alt, az } in degrees
 */
function equatorialToHorizontal(raDeg, decDeg, lstDegVal, latDeg) {
    const ha = (lstDegVal - raDeg + 360) % 360;
    const haRad = ha * DEG2RAD;
    const decRad = decDeg * DEG2RAD;
    const latRad = latDeg * DEG2RAD;

    const sinAlt = Math.sin(decRad) * Math.sin(latRad) +
        Math.cos(decRad) * Math.cos(latRad) * Math.cos(haRad);
    const alt = Math.asin(sinAlt);

    const cosAz = (Math.sin(decRad) - Math.sin(alt) * Math.sin(latRad)) /
        (Math.cos(alt) * Math.cos(latRad));
    let az = Math.acos(Math.max(-1, Math.min(1, cosAz)));
    if (Math.sin(haRad) > 0) az = 2 * Math.PI - az;

    return { alt: alt * RAD2DEG, az: az * RAD2DEG };
}

/**
 * Project altitude/azimuth onto canvas coordinates (stereographic)
 * Center of projection is zenith; azimuth 0 = North (top)
 * Returns { x, y } in normalized coordinates (-1 to 1 range for horizon)
 */
function projectSky(altDeg, azDeg) {
    // Stereographic projection from zenith
    const r = Math.cos(altDeg * DEG2RAD) / (1 + Math.sin(altDeg * DEG2RAD));
    // Azimuth: 0=N (up), 90=E (right), 180=S (down), 270=W (left)
    // But for observer facing south, we rotate so S is center-bottom area
    const azRad = azDeg * DEG2RAD;
    const x = r * Math.sin(azRad);
    const y = -r * Math.cos(azRad); // negative because canvas y is inverted
    return { x, y };
}

/**
 * Moon's approximate RA/Dec for March 3, 2026
 * During the eclipse, the Moon is in Leo, near the ecliptic
 * At eclipse maximum (20:34 JST), Moon is at approximately RA 11h 14m, Dec +8.5°
 * It moves roughly 0.5°/hour in RA
 */
function getMoonRADec() {
    if (!isEclipseDate()) {
        // Rough approximation: moon moves ~13° per day in RA
        const refDate = new Date(2026, 2, 3, 20, 34, 0);
        const daysDiff = (state.simDate.getTime() - refDate.getTime()) / 86400000;
        return { ra: 168.5 + daysDiff * 13.2, dec: 8.5 - daysDiff * 2 };
    }
    const m = getSimMinutesJST();
    const refMinutes = 20 * 60 + 34; // maximum at 20:34
    const hoursDiff = (m - refMinutes) / 60;
    return {
        ra: 168.5 + hoursDiff * 0.55,   // slow RA motion
        dec: 8.5 + hoursDiff * 0.02     // very slow Dec motion
    };
}

// =============================================================
// Compute visible stars for current simulation time
// =============================================================
function computeVisibleStars(w, h) {
    const jd = dateToJD(state.simDate);
    const lst = lstDeg(jd, OBSERVER_LON);
    const result = [];

    for (const star of STAR_CATALOG) {
        const [ra, dec, mag, name] = star;
        const { alt, az } = equatorialToHorizontal(ra, dec, lst, OBSERVER_LAT);
        if (alt < -2) continue; // below horizon (small buffer for atmospheric refraction label)

        result.push({ ra, dec, mag, name, alt, az });
    }
    return result;
}

// =============================================================
// Init
// =============================================================
function init() {
    resizeCanvas();
    bindEvents();
    updateInputsFromState();
    requestAnimationFrame(tick);
}

function resizeCanvas() {
    const container = canvas.parentElement;
    canvas.width = container.clientWidth * devicePixelRatio;
    canvas.height = container.clientHeight * devicePixelRatio;
    ctx.setTransform(devicePixelRatio, 0, 0, devicePixelRatio, 0, 0);
}

// === Event Binding ===
function bindEvents() {
    window.addEventListener('resize', resizeCanvas);

    btnPlay.addEventListener('click', () => {
        state.playing = !state.playing;
        btnPlay.textContent = state.playing ? '⏸' : '▶';
        btnPlay.classList.toggle('playing', state.playing);
        if (state.playing) state.lastTimestamp = null;
    });

    btnReset.addEventListener('click', () => {
        state.simDate = new Date(2026, 2, 3, 17, 44, 0);
        state.playing = false;
        btnPlay.textContent = '▶';
        btnPlay.classList.remove('playing');
        updateInputsFromState();
    });

    btnStep.addEventListener('click', () => {
        state.simDate = new Date(state.simDate.getTime() + 60000);
        updateInputsFromState();
    });

    speedSlider.addEventListener('input', () => {
        state.speedIndex = parseInt(speedSlider.value);
        speedLabel.textContent = '×' + SPEED_PRESETS[state.speedIndex];
    });

    dateInput.addEventListener('change', () => {
        const parts = dateInput.value.split('-');
        state.simDate.setFullYear(parseInt(parts[0]), parseInt(parts[1]) - 1, parseInt(parts[2]));
    });

    timeInput.addEventListener('change', () => {
        const parts = timeInput.value.split(':');
        state.simDate.setHours(parseInt(parts[0]), parseInt(parts[1]), parts[2] ? parseInt(parts[2]) : 0);
    });

    btnViewOrbit.addEventListener('click', () => {
        state.viewMode = 'orbit';
        btnViewOrbit.classList.add('active');
        btnViewSky.classList.remove('active');
    });

    btnViewSky.addEventListener('click', () => {
        state.viewMode = 'sky';
        btnViewSky.classList.add('active');
        btnViewOrbit.classList.remove('active');
    });

    document.querySelectorAll('#phase-timeline li').forEach((li, i) => {
        li.addEventListener('click', () => {
            state.simDate = new Date(2026, 2, 3, ECLIPSE_PHASES[i].jstHour, ECLIPSE_PHASES[i].jstMin, 0);
            updateInputsFromState();
        });
    });
}

function updateInputsFromState() {
    const d = state.simDate;
    dateInput.value = `${d.getFullYear()}-${String(d.getMonth() + 1).padStart(2, '0')}-${String(d.getDate()).padStart(2, '0')}`;
    timeInput.value = `${String(d.getHours()).padStart(2, '0')}:${String(d.getMinutes()).padStart(2, '0')}:${String(d.getSeconds()).padStart(2, '0')}`;
}

// === Animation Loop ===
function tick(timestamp) {
    if (state.playing) {
        if (state.lastTimestamp === null) state.lastTimestamp = timestamp;
        const dtReal = (timestamp - state.lastTimestamp) / 1000;
        const speed = SPEED_PRESETS[state.speedIndex];
        state.simDate = new Date(state.simDate.getTime() + dtReal * speed * 1000);
        state.lastTimestamp = timestamp;
        updateInputsFromState();
    } else {
        state.lastTimestamp = null;
    }

    draw(timestamp);
    requestAnimationFrame(tick);
}

// === Simulation helpers ===
function getSimMinutesJST() {
    const d = state.simDate;
    return d.getHours() * 60 + d.getMinutes() + d.getSeconds() / 60;
}

function isEclipseDate() {
    const d = state.simDate;
    return d.getFullYear() === 2026 && d.getMonth() === 2 && d.getDate() === 3;
}

function getCurrentPhaseIndex() {
    if (!isEclipseDate()) return -1;
    const m = getSimMinutesJST();
    for (let i = PHASE_MINUTES.length - 1; i >= 0; i--) {
        if (m >= PHASE_MINUTES[i]) return i;
    }
    return -1;
}

function getCurrentPhaseName() {
    const idx = getCurrentPhaseIndex();
    if (idx < 0) return '月食なし';
    if (idx >= PHASE_MINUTES.length - 1) return '月食終了';
    return ECLIPSE_PHASES[idx].label;
}

function getMoonProgress() {
    if (!isEclipseDate()) return -1;
    const m = getSimMinutesJST();
    const start = PHASE_MINUTES[0];
    const end = PHASE_MINUTES[PHASE_MINUTES.length - 1];
    if (m < start) return (m - start) / (end - start);
    if (m > end) return 1 + (m - end) / (end - start);
    return (m - start) / (end - start);
}

function getEclipseFraction() {
    if (!isEclipseDate()) return 0;
    const m = getSimMinutesJST();
    const pStart = PHASE_MINUTES[0];
    const partStart = PHASE_MINUTES[1];
    const totStart = PHASE_MINUTES[2];
    const totEnd = PHASE_MINUTES[4];
    const partEnd = PHASE_MINUTES[5];
    const pEnd = PHASE_MINUTES[6];

    if (m < pStart || m > pEnd) return 0;
    if (m >= totStart && m <= totEnd) return 1;
    if (m >= partStart && m < totStart) return (m - partStart) / (totStart - partStart);
    if (m > totEnd && m <= partEnd) return 1 - (m - totEnd) / (partEnd - totEnd);
    if (m >= pStart && m < partStart) return (m - pStart) / (partStart - pStart) * 0.15;
    if (m > partEnd && m <= pEnd) return (1 - (m - partEnd) / (pEnd - partEnd)) * 0.15;
    return 0;
}

// =============================================================
// Drawing
// =============================================================
function draw(timestamp) {
    const w = canvas.width / devicePixelRatio;
    const h = canvas.height / devicePixelRatio;
    ctx.clearRect(0, 0, w, h);

    if (state.viewMode === 'orbit') {
        drawOrbitViewStars(w, h, timestamp);
        drawOrbitView(w, h, timestamp);
    } else {
        drawSkyView(w, h, timestamp);
    }
    updateUI();
}

// =============================================================
// Orbit View — real stars as background (simplified projection)
// =============================================================
function drawOrbitViewStars(w, h, timestamp) {
    const jd = dateToJD(state.simDate);
    const lst = lstDeg(jd, OBSERVER_LON);
    const t = timestamp / 1000;

    for (const star of STAR_CATALOG) {
        const [ra, dec, mag] = star;
        // Simple wrap: use RA offset by LST to create rotation
        const x = ((ra - lst + 540) % 360) / 360 * w;
        const y = (90 - dec) / 180 * h;
        // Magnitude to radius and alpha
        const brightness = Math.max(0.15, 1 - (mag + 1.5) / 7);
        const r = Math.max(0.4, (5.5 - mag) / 3.5);
        const twinkle = 0.7 + 0.3 * Math.sin(t * (1.5 + (ra * 0.01 % 1) * 2));
        const alpha = brightness * twinkle;

        ctx.beginPath();
        ctx.arc(x, y, r, 0, Math.PI * 2);
        ctx.fillStyle = `rgba(220, 225, 255, ${alpha})`;
        ctx.fill();
    }
}

// =============================================================
// Orbit View (diagram)
// =============================================================
function drawOrbitView(w, h, timestamp) {
    const cx = w * 0.45;
    const cy = h * 0.5;
    const scale = Math.min(w, h) * 0.35;

    // Earth
    const earthR = scale * 0.18;
    drawEarth(cx, cy, earthR);

    // Shadows
    const umbraR = scale * 0.42;
    const penumbraR = scale * 0.7;

    ctx.beginPath();
    ctx.arc(cx, cy, penumbraR, 0, Math.PI * 2);
    ctx.fillStyle = 'rgba(30, 20, 50, 0.35)';
    ctx.fill();
    ctx.strokeStyle = 'rgba(60, 50, 90, 0.4)';
    ctx.lineWidth = 1;
    ctx.setLineDash([4, 4]);
    ctx.stroke();
    ctx.setLineDash([]);

    ctx.beginPath();
    ctx.arc(cx, cy, umbraR, 0, Math.PI * 2);
    ctx.fillStyle = 'rgba(10, 5, 20, 0.6)';
    ctx.fill();
    ctx.strokeStyle = 'rgba(80, 40, 40, 0.5)';
    ctx.lineWidth = 1.5;
    ctx.stroke();

    ctx.font = '11px "Noto Sans JP", sans-serif';
    ctx.fillStyle = 'rgba(136, 136, 170, 0.6)';
    ctx.textAlign = 'center';
    ctx.fillText('本影（Umbra）', cx, cy - umbraR - 6);
    ctx.fillText('半影（Penumbra）', cx, cy - penumbraR - 6);

    // Moon orbit path
    const orbitCenterY = cy - umbraR * 0.15;
    const orbitWidth = penumbraR * 2.2;
    ctx.beginPath();
    ctx.moveTo(cx - orbitWidth * 0.6, orbitCenterY);
    ctx.lineTo(cx + orbitWidth * 0.6, orbitCenterY);
    ctx.strokeStyle = 'rgba(255, 232, 160, 0.2)';
    ctx.lineWidth = 1;
    ctx.setLineDash([6, 4]);
    ctx.stroke();
    ctx.setLineDash([]);

    const arrowX = cx + orbitWidth * 0.55;
    ctx.beginPath();
    ctx.moveTo(arrowX, orbitCenterY);
    ctx.lineTo(arrowX - 8, orbitCenterY - 5);
    ctx.moveTo(arrowX, orbitCenterY);
    ctx.lineTo(arrowX - 8, orbitCenterY + 5);
    ctx.strokeStyle = 'rgba(255, 232, 160, 0.4)';
    ctx.lineWidth = 1.5;
    ctx.stroke();

    // Moon position
    const progress = getMoonProgress();
    const moonX = cx + (progress - 0.5) * orbitWidth * 1.0;
    const moonY = orbitCenterY;
    const moonR = scale * 0.07;

    // Trail
    if (isEclipseDate()) {
        for (let i = 0; i < 20; i++) {
            const tp = progress - (i + 1) * 0.01;
            const tx = cx + (tp - 0.5) * orbitWidth * 1.0;
            const alpha = 0.3 * (1 - i / 20);
            ctx.beginPath();
            ctx.arc(tx, moonY, 2, 0, Math.PI * 2);
            ctx.fillStyle = `rgba(255, 232, 160, ${alpha})`;
            ctx.fill();
        }
    }

    drawMoon(moonX, moonY, moonR, timestamp);

    // Phase markers
    ECLIPSE_PHASES.forEach((phase, i) => {
        const pp = (PHASE_MINUTES[i] - PHASE_MINUTES[0]) / (PHASE_MINUTES[6] - PHASE_MINUTES[0]);
        const px = cx + (pp - 0.5) * orbitWidth * 1.0;
        const isActive = i === getCurrentPhaseIndex();
        ctx.beginPath();
        ctx.arc(px, moonY, 3, 0, Math.PI * 2);
        ctx.fillStyle = isActive ? '#ff6644' : 'rgba(136, 136, 170, 0.4)';
        ctx.fill();
        const labelY = i % 2 === 0 ? moonY + 22 : moonY - 14;
        ctx.font = '9px "Orbitron", monospace';
        ctx.fillStyle = isActive ? '#ff6644' : 'rgba(136, 136, 170, 0.5)';
        ctx.textAlign = 'center';
        ctx.fillText(`${String(phase.jstHour).padStart(2, '0')}:${String(phase.jstMin).padStart(2, '0')}`, px, labelY);
    });

    ctx.font = '12px "Noto Sans JP", sans-serif';
    ctx.fillStyle = 'rgba(255, 200, 80, 0.5)';
    ctx.textAlign = 'left';
    ctx.fillText('← 太陽光', w - 80, cy);
    for (let i = 0; i < 5; i++) {
        const ry = cy - 60 + i * 30;
        ctx.beginPath();
        ctx.moveTo(w, ry);
        ctx.lineTo(w - 40, ry);
        ctx.strokeStyle = `rgba(255, 200, 80, ${0.1 + i * 0.02})`;
        ctx.lineWidth = 1;
        ctx.stroke();
    }
}

// =============================================================
// Sky View — real stars projected with Alt/Az
// =============================================================
function drawSkyView(w, h, timestamp) {
    const jd = dateToJD(state.simDate);
    const lst = lstDeg(jd, OBSERVER_LON);

    // Canvas mapping: we show a wide-field view centered on the south
    // Map altitude 0-90° to vertical, azimuth ~90-270° (E-S-W) to horizontal
    const horizonY = h * 0.85;
    const skyHeight = h * 0.80;
    const skyWidth = w * 0.95;
    const centerAz = 180; // south
    const azRange = 210;  // degrees of azimuth visible (E to W plus some)

    // Background gradient: darker at top (zenith), slightly lighter near horizon
    const skyGrad = ctx.createLinearGradient(0, 0, 0, horizonY);
    skyGrad.addColorStop(0, '#020208');
    skyGrad.addColorStop(0.7, '#060612');
    skyGrad.addColorStop(1, '#0a0a1a');
    ctx.fillStyle = skyGrad;
    ctx.fillRect(0, 0, w, horizonY);

    // Draw real stars
    for (const star of STAR_CATALOG) {
        const [ra, dec, mag, name] = star;
        const { alt, az } = equatorialToHorizontal(ra, dec, lst, OBSERVER_LAT);
        if (alt < 0) continue;

        // Map to screen
        const sx = mapAzToX(az, centerAz, azRange, w);
        const sy = mapAltToY(alt, horizonY, skyHeight);

        if (sx < -10 || sx > w + 10) continue;

        // Magnitude → visual size and brightness
        const radius = Math.max(0.5, (5.5 - mag) / 2.5);
        const brightness = Math.max(0.2, Math.min(1, (6 - mag) / 6));
        const t = timestamp / 1000;
        const twinkle = 0.75 + 0.25 * Math.sin(t * (1.2 + (ra * 0.007 % 1) * 2));
        const alpha = brightness * twinkle;

        // Star color by rough spectral type (based on magnitude/position heuristic)
        let color;
        if (mag < 0.5) {
            // Very bright: slightly warm/cool tints
            if (dec > 30) color = `rgba(200, 210, 255, ${alpha})`; // blue-ish
            else color = `rgba(255, 240, 200, ${alpha})`; // warm
        } else {
            color = `rgba(220, 225, 255, ${alpha})`;
        }

        // Draw glow for bright stars
        if (mag < 2) {
            const glowR = radius * 3;
            const glow = ctx.createRadialGradient(sx, sy, 0, sx, sy, glowR);
            glow.addColorStop(0, `rgba(200, 210, 255, ${alpha * 0.3})`);
            glow.addColorStop(1, `rgba(200, 210, 255, 0)`);
            ctx.beginPath();
            ctx.arc(sx, sy, glowR, 0, Math.PI * 2);
            ctx.fillStyle = glow;
            ctx.fill();
        }

        ctx.beginPath();
        ctx.arc(sx, sy, radius, 0, Math.PI * 2);
        ctx.fillStyle = color;
        ctx.fill();

        // Draw star name if it has one and is bright enough
        if (name && mag < 2.5) {
            ctx.font = '9px "Noto Sans JP", sans-serif';
            ctx.fillStyle = `rgba(180, 190, 220, ${alpha * 0.7})`;
            ctx.textAlign = 'left';
            ctx.fillText(name, sx + radius + 4, sy + 3);
        }
    }

    // Horizon line
    ctx.beginPath();
    ctx.moveTo(0, horizonY);
    ctx.lineTo(w, horizonY);
    ctx.strokeStyle = 'rgba(60, 80, 60, 0.6)';
    ctx.lineWidth = 2;
    ctx.stroke();

    // Horizon glow
    const hGlow = ctx.createLinearGradient(0, horizonY - 20, 0, horizonY);
    hGlow.addColorStop(0, 'rgba(40, 50, 30, 0)');
    hGlow.addColorStop(1, 'rgba(40, 50, 30, 0.15)');
    ctx.fillStyle = hGlow;
    ctx.fillRect(0, horizonY - 20, w, 20);

    // Ground
    ctx.fillStyle = 'rgba(10, 15, 8, 0.9)';
    ctx.fillRect(0, horizonY, w, h - horizonY);

    // Direction labels
    ctx.font = '12px "Noto Sans JP", sans-serif';
    ctx.fillStyle = 'rgba(100, 120, 80, 0.7)';
    ctx.textAlign = 'center';
    const dirs = [
        { az: 0, label: '北' },
        { az: 45, label: '北東' },
        { az: 90, label: '東' },
        { az: 135, label: '南東' },
        { az: 180, label: '南' },
        { az: 225, label: '南西' },
        { az: 270, label: '西' },
        { az: 315, label: '北西' },
    ];
    dirs.forEach(d => {
        const dx = mapAzToX(d.az, centerAz, azRange, w);
        if (dx > 20 && dx < w - 20) {
            ctx.fillText(d.label, dx, horizonY + 16);
            // Small tick
            ctx.beginPath();
            ctx.moveTo(dx, horizonY - 3);
            ctx.lineTo(dx, horizonY + 3);
            ctx.strokeStyle = 'rgba(100, 120, 80, 0.4)';
            ctx.lineWidth = 1;
            ctx.stroke();
        }
    });

    // Altitude guide lines
    ctx.setLineDash([2, 6]);
    ctx.strokeStyle = 'rgba(60, 60, 90, 0.2)';
    ctx.lineWidth = 0.5;
    for (let alt = 15; alt <= 75; alt += 15) {
        const y = mapAltToY(alt, horizonY, skyHeight);
        ctx.beginPath();
        ctx.moveTo(0, y);
        ctx.lineTo(w, y);
        ctx.stroke();
        ctx.font = '8px "Orbitron", monospace';
        ctx.fillStyle = 'rgba(100, 100, 140, 0.3)';
        ctx.textAlign = 'right';
        ctx.fillText(`${alt}°`, w - 5, y - 2);
    }
    ctx.setLineDash([]);

    // === Draw Moon ===
    const moonCoord = getMoonRADec();
    const { alt: moonAlt, az: moonAz } = equatorialToHorizontal(moonCoord.ra, moonCoord.dec, lst, OBSERVER_LAT);
    const moonX = mapAzToX(moonAz, centerAz, azRange, w);
    const moonY = mapAltToY(Math.max(0, moonAlt), horizonY, skyHeight);
    const moonR = Math.min(w, h) * 0.05;

    // Moon trail
    if (isEclipseDate()) {
        for (let i = 1; i <= 20; i++) {
            const pastDate = new Date(state.simDate.getTime() - i * 10 * 60000);
            const pastJD = dateToJD(pastDate);
            const pastLST = lstDeg(pastJD, OBSERVER_LON);
            const pastMoon = getMoonRADecAt(pastDate);
            const { alt: pAlt, az: pAz } = equatorialToHorizontal(pastMoon.ra, pastMoon.dec, pastLST, OBSERVER_LAT);
            if (pAlt < 0) continue;
            const px = mapAzToX(pAz, centerAz, azRange, w);
            const py = mapAltToY(pAlt, horizonY, skyHeight);
            const alpha = 0.25 * (1 - i / 20);
            ctx.beginPath();
            ctx.arc(px, py, 2, 0, Math.PI * 2);
            ctx.fillStyle = `rgba(255, 232, 160, ${alpha})`;
            ctx.fill();
        }
    }

    // Draw moon eclipse path (dotted line across the sky)
    ctx.setLineDash([4, 6]);
    ctx.strokeStyle = 'rgba(255, 232, 160, 0.12)';
    ctx.lineWidth = 1;
    ctx.beginPath();
    let started = false;
    for (let minutes = PHASE_MINUTES[0]; minutes <= PHASE_MINUTES[6]; minutes += 5) {
        const pathDate = new Date(2026, 2, 3, Math.floor(minutes / 60), minutes % 60, 0);
        const pathJD = dateToJD(pathDate);
        const pathLST = lstDeg(pathJD, OBSERVER_LON);
        const pathMoon = getMoonRADecAt(pathDate);
        const { alt: pAlt, az: pAz } = equatorialToHorizontal(pathMoon.ra, pathMoon.dec, pathLST, OBSERVER_LAT);
        if (pAlt < 0) continue;
        const px = mapAzToX(pAz, centerAz, azRange, w);
        const py = mapAltToY(pAlt, horizonY, skyHeight);
        if (!started) { ctx.moveTo(px, py); started = true; }
        else ctx.lineTo(px, py);
    }
    ctx.stroke();
    ctx.setLineDash([]);

    // Phase markers on the moon path
    ECLIPSE_PHASES.forEach((phase, i) => {
        const pathDate = new Date(2026, 2, 3, phase.jstHour, phase.jstMin, 0);
        const pathJD = dateToJD(pathDate);
        const pathLST = lstDeg(pathJD, OBSERVER_LON);
        const pathMoon = getMoonRADecAt(pathDate);
        const { alt: pAlt, az: pAz } = equatorialToHorizontal(pathMoon.ra, pathMoon.dec, pathLST, OBSERVER_LAT);
        if (pAlt < 0) return;
        const px = mapAzToX(pAz, centerAz, azRange, w);
        const py = mapAltToY(pAlt, horizonY, skyHeight);
        const isActive = i === getCurrentPhaseIndex();

        ctx.beginPath();
        ctx.arc(px, py, 3, 0, Math.PI * 2);
        ctx.fillStyle = isActive ? '#ff6644' : 'rgba(136, 136, 170, 0.3)';
        ctx.fill();

        ctx.font = '9px "Orbitron", monospace';
        ctx.fillStyle = isActive ? '#ff6644' : 'rgba(136, 136, 170, 0.4)';
        ctx.textAlign = 'center';
        ctx.fillText(`${String(phase.jstHour).padStart(2, '0')}:${String(phase.jstMin).padStart(2, '0')}`, px, py - 8);
    });

    // Draw the moon
    if (moonAlt > -2) {
        drawMoon(moonX, moonY, moonR, timestamp);
        // Altitude label
        ctx.font = '10px "Noto Sans JP", sans-serif';
        ctx.fillStyle = 'rgba(255, 232, 160, 0.6)';
        ctx.textAlign = 'left';
        ctx.fillText(`高度: ${Math.round(moonAlt)}°`, moonX + moonR + 10, moonY);
        ctx.fillText(`方位: ${Math.round(moonAz)}°`, moonX + moonR + 10, moonY + 14);
    }
}

/**
 * Map azimuth to canvas X. Center azimuth is in the middle.
 */
function mapAzToX(az, centerAz, range, w) {
    let diff = az - centerAz;
    if (diff > 180) diff -= 360;
    if (diff < -180) diff += 360;
    return w / 2 + (diff / range) * w;
}

/**
 * Map altitude to canvas Y. 0° at horizonY, 90° at top.
 */
function mapAltToY(alt, horizonY, skyHeight) {
    return horizonY - (alt / 90) * skyHeight;
}

/**
 * Moon RA/Dec at a specific date
 */
function getMoonRADecAt(d) {
    const refDate = new Date(2026, 2, 3, 20, 34, 0);
    const hoursDiff = (d.getTime() - refDate.getTime()) / 3600000;
    return {
        ra: 168.5 + hoursDiff * 0.55,
        dec: 8.5 + hoursDiff * 0.02
    };
}

// =============================================================
// Draw Earth
// =============================================================
function drawEarth(x, y, r) {
    const glow = ctx.createRadialGradient(x, y, r * 0.8, x, y, r * 1.8);
    glow.addColorStop(0, 'rgba(60, 120, 200, 0.15)');
    glow.addColorStop(1, 'rgba(60, 120, 200, 0)');
    ctx.beginPath();
    ctx.arc(x, y, r * 1.8, 0, Math.PI * 2);
    ctx.fillStyle = glow;
    ctx.fill();

    const grad = ctx.createRadialGradient(x - r * 0.3, y - r * 0.3, 0, x, y, r);
    grad.addColorStop(0, '#4488cc');
    grad.addColorStop(0.5, '#2266aa');
    grad.addColorStop(1, '#114477');
    ctx.beginPath();
    ctx.arc(x, y, r, 0, Math.PI * 2);
    ctx.fillStyle = grad;
    ctx.fill();

    ctx.font = '12px "Noto Sans JP", sans-serif';
    ctx.fillStyle = 'rgba(200, 220, 255, 0.7)';
    ctx.textAlign = 'center';
    ctx.fillText('地球', x, y + r + 18);
}

// =============================================================
// Draw Moon with Eclipse Shading
// =============================================================
function drawMoon(x, y, r, timestamp) {
    const eclipseFrac = getEclipseFraction();
    const phaseIdx = getCurrentPhaseIndex();
    const isTotality = phaseIdx >= 2 && phaseIdx <= 4;

    // Glow
    const glowAlpha = 0.2 * (1 - eclipseFrac * 0.8);
    const glowGrad = ctx.createRadialGradient(x, y, r * 0.8, x, y, r * 2.5);
    glowGrad.addColorStop(0, `rgba(255, 232, 160, ${glowAlpha})`);
    glowGrad.addColorStop(1, 'rgba(255, 232, 160, 0)');
    ctx.beginPath();
    ctx.arc(x, y, r * 2.5, 0, Math.PI * 2);
    ctx.fillStyle = glowGrad;
    ctx.fill();

    // Moon body
    const moonGrad = ctx.createRadialGradient(x - r * 0.2, y - r * 0.2, 0, x, y, r);
    if (isTotality) {
        const pulse = 0.85 + 0.15 * Math.sin(timestamp / 2000);
        moonGrad.addColorStop(0, `rgba(180, 60, 30, ${pulse})`);
        moonGrad.addColorStop(0.6, `rgba(140, 40, 20, ${pulse})`);
        moonGrad.addColorStop(1, `rgba(80, 20, 10, ${pulse * 0.8})`);
    } else {
        moonGrad.addColorStop(0, '#ffe8a0');
        moonGrad.addColorStop(0.5, '#eedd88');
        moonGrad.addColorStop(1, '#ccbb66');
    }
    ctx.beginPath();
    ctx.arc(x, y, r, 0, Math.PI * 2);
    ctx.fillStyle = moonGrad;
    ctx.fill();

    // Shadow overlay for partial
    if (eclipseFrac > 0 && !isTotality) {
        ctx.save();
        ctx.beginPath();
        ctx.arc(x, y, r, 0, Math.PI * 2);
        ctx.clip();
        const isIngress = getSimMinutesJST() < PHASE_MINUTES[3];
        const shadowOffsetX = isIngress
            ? -r * 2 * (1 - eclipseFrac)
            : r * 2 * (1 - eclipseFrac);
        const shadowGrad = ctx.createRadialGradient(x + shadowOffsetX, y, 0, x + shadowOffsetX, y, r * 2);
        shadowGrad.addColorStop(0, 'rgba(5, 2, 10, 0.95)');
        shadowGrad.addColorStop(0.5, 'rgba(5, 2, 10, 0.7)');
        shadowGrad.addColorStop(1, 'rgba(5, 2, 10, 0)');
        ctx.fillStyle = shadowGrad;
        ctx.fillRect(x - r, y - r, r * 2, r * 2);
        ctx.restore();
    }

    // Penumbral darkening
    if (eclipseFrac > 0 && eclipseFrac < 0.15 && !isTotality) {
        ctx.beginPath();
        ctx.arc(x, y, r, 0, Math.PI * 2);
        ctx.fillStyle = `rgba(5, 2, 10, ${eclipseFrac * 2})`;
        ctx.fill();
    }

    ctx.font = '10px "Noto Sans JP", sans-serif';
    ctx.fillStyle = 'rgba(255, 232, 160, 0.6)';
    ctx.textAlign = 'center';
    ctx.fillText('月', x, y + r + 14);
}

// =============================================================
// UI Updates
// =============================================================
function updateUI() {
    const d = state.simDate;
    simTimeDisplay.textContent = `${String(d.getHours()).padStart(2, '0')}:${String(d.getMinutes()).padStart(2, '0')}:${String(d.getSeconds()).padStart(2, '0')} JST`;
    phaseLabel.textContent = getCurrentPhaseName();
    const phaseIdx = getCurrentPhaseIndex();
    document.querySelectorAll('#phase-timeline li').forEach((li, i) => {
        li.classList.toggle('active', i === phaseIdx);
    });
}

// === Start ===
init();
