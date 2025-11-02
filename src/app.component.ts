import { Component, ChangeDetectionStrategy, signal, OnDestroy, computed, ViewChild, ElementRef, effect } from '@angular/core';
import { CommonModule, DecimalPipe } from '@angular/common';

type VisualizationMode = 'waveform' | 'spectrum';
type CalibrationState = 'idle' | 'capturing' | 'complete';
type MetronomeSound = 'click' | 'beep';
interface ChordInfo {
  name: string;
  midiNotes: number[];
}

@Component({
  selector: 'app-root',
  templateUrl: './app.component.html',
  changeDetection: ChangeDetectionStrategy.OnPush,
  standalone: true,
  imports: [CommonModule],
})
export class AppComponent implements OnDestroy {
  isListening = signal(false);
  note = signal('...');
  frequency = signal(0);
  detune = signal(0); // in cents, from -50 to +50
  errorMessage = signal<string | null>(null);
  detectedChord = signal<ChordInfo | null>(null);
  visualizationMode = signal<VisualizationMode>('waveform');

  // UI State Signals
  showCalibrationUI = signal(false);
  showSettingsUI = signal(false);
  showMetronomeUI = signal(false);

  // Calibration signals
  calibrationState = signal<CalibrationState>('idle');
  noiseProfile = signal<Float32Array | null>(null);
  calibratedRmsThreshold = signal(0.01); // Default sensitivity

  // Sensitivity Signals
  sensitivitySliderValue = signal(1.0); // UI slider value from 0.2 (less) to 5 (more)
  sensitivityMultiplier = computed(() => 1 / this.sensitivitySliderValue()); // Invert slider for multiplier
  effectiveRmsThreshold = computed(() => this.calibratedRmsThreshold() * this.sensitivityMultiplier());

  // MIDI Output Signals
  midiOutputStatus = signal('...');
  private lastDetectedMidiNote = signal<number | null>(null);
  private lastDetectedMidiChord = signal<number[] | null>(null);
  
  // Metronome signals
  isMetronomeOn = signal(false);
  metronomeBpm = signal(120);
  metronomeSound = signal<MetronomeSound>('click');
  beatPulseActive = signal(false);
  private metronomeTimerId: number | null = null;
  private nextNoteTime = 0.0;
  private lookahead = 25.0; // How often we schedule, in ms
  private scheduleAheadTime = 0.1; // How far ahead to schedule audio, in s

  // Piano Roll Data
  readonly whiteKeys = [
    { name: 'C', midiNote: 60, position: 0 },
    { name: 'D', midiNote: 62, position: 100/7 * 1 },
    { name: 'E', midiNote: 64, position: 100/7 * 2 },
    { name: 'F', midiNote: 65, position: 100/7 * 3 },
    { name: 'G', midiNote: 67, position: 100/7 * 4 },
    { name: 'A', midiNote: 69, position: 100/7 * 5 },
    { name: 'B', midiNote: 71, position: 100/7 * 6 },
  ];

  readonly blackKeys = [
    { name: 'C#', midiNote: 61, position: (100/7) * 1 - (100/14)/2 },
    { name: 'D#', midiNote: 63, position: (100/7) * 2 - (100/14)/2 },
    { name: 'F#', midiNote: 66, position: (100/7) * 4 - (100/14)/2 },
    { name: 'G#', midiNote: 68, position: (100/7) * 5 - (100/14)/2 },
    { name: 'A#', midiNote: 70, position: (100/7) * 6 - (100/14)/2 },
  ];

  // Computed properties for UI logic
  noteName = computed(() => this.note().slice(0, -1));
  octave = computed(() => this.note().slice(-1));
  isInTune = computed(() => Math.abs(this.detune()) < 5);
  sharpOrFlat = computed(() => {
    if (!this.isListening() || this.detectedChord()) return '';
    const detuneVal = this.detune();
    if (Math.abs(detuneVal) < 2) return '●';
    if (detuneVal > 0) return '♯';
    return '♭';
  });
  
  detunePercent = computed(() => (this.detune() / 50) * 120);

  cardStyle = computed(() => {
    let baseShadow = 'none';
    let transition = 'box-shadow 0.5s ease-out';

    if (this.isListening()) {
      if (this.detectedChord()) {
        baseShadow = '0 0 20px 3px rgba(34, 211, 238, 0.5)'; // cyan-400
        transition = 'box-shadow 0.3s ease-in';
      } else if (this.frequency() > 0) {
        const detuneAbs = Math.abs(this.detune());
        if (detuneAbs < 5) {
          baseShadow = '0 0 25px 5px rgba(74, 222, 128, 0.7)'; // green-400
          transition = 'box-shadow 0.2s ease-in';
        } else if (detuneAbs < 15) {
          baseShadow = '0 0 20px 3px rgba(34, 211, 238, 0.5)'; // cyan-400
          transition = 'box-shadow 0.3s ease-in';
        }
      }
    }

    const beatPulseShadow = '0 0 35px 8px rgba(255, 255, 255, 0.7)';
    if (this.beatPulseActive()) {
      const finalShadow = baseShadow === 'none' ? beatPulseShadow : `${baseShadow}, ${beatPulseShadow}`;
      return {
        'box-shadow': finalShadow,
        'transition': 'box-shadow 0.05s ease-out'
      };
    }
    
    return { 'box-shadow': baseShadow, 'transition': transition };
  });

  @ViewChild('visualizationCanvas')
  set visualizationCanvas(el: ElementRef<HTMLCanvasElement> | undefined) {
    if (el) {
      this._visualizationCanvas = el;
      this.canvasContext = el.nativeElement.getContext('2d');
      const canvas = el.nativeElement;
      setTimeout(() => {
        canvas.width = canvas.offsetWidth;
        canvas.height = canvas.offsetHeight;
      }, 0);
    } else {
      this._visualizationCanvas = undefined;
      this.canvasContext = null;
    }
  }
  private _visualizationCanvas: ElementRef<HTMLCanvasElement> | undefined;
  private canvasContext: CanvasRenderingContext2D | null = null;

  private audioContext: AudioContext | null = null;
  private analyser: AnalyserNode | null = null;
  private mediaStreamSource: MediaStreamAudioSourceNode | null = null;
  private animationFrameId: number | null = null;
  private timeDomainData: Float32Array | null = null;
  private frequencyData: Float32Array | null = null;

  private readonly NOTE_STRINGS = ['C', 'C#', 'D', 'D#', 'E', 'F', 'F#', 'G', 'G#', 'A', 'A#', 'B'];
  private readonly CHORD_DEFINITIONS: { [key: string]: number[] } = {
    'Major': [0, 4, 7],
    'Minor': [0, 3, 7],
  };

  constructor() {
    effect(() => {
      if (this.isMetronomeOn() && this.isListening()) {
        this.startMetronomeScheduler();
      } else {
        this.stopMetronomeScheduler();
      }
    });
  }

  isNoteInChord(noteIndex: number): boolean {
    const chord = this.detectedChord();
    if (!chord) return false;
    // Check if any midi note in the chord matches the noteIndex (e.g. C, C#, D...)
    return chord.midiNotes.some(midi => midi % 12 === noteIndex);
  }

  toggleMicrophone(): void {
    if (this.isListening()) {
      this.stopListening();
    } else {
      this.startListening();
    }
  }

  setVisualizationMode(mode: VisualizationMode): void {
    this.visualizationMode.set(mode);
  }

  toggleCalibrationUI(): void {
    this.showSettingsUI.set(false);
    this.showMetronomeUI.set(false);
    this.showCalibrationUI.update(v => !v);
  }

  toggleSettingsUI(): void {
    this.showCalibrationUI.set(false);
    this.showMetronomeUI.set(false);
    this.calibrationState.set('idle');
    this.showSettingsUI.update(v => !v);
  }

  toggleMetronomeUI(): void {
    this.showCalibrationUI.set(false);
    this.showSettingsUI.set(false);
    this.showMetronomeUI.update(v => !v);
    if (!this.showMetronomeUI()) {
      this.isMetronomeOn.set(false);
    }
  }

  onSensitivityChange(event: Event): void {
    const value = parseFloat((event.target as HTMLInputElement).value);
    this.sensitivitySliderValue.set(value);
  }

  resetCalibration(): void {
    this.noiseProfile.set(null);
    this.calibratedRmsThreshold.set(0.01);
    this.sensitivitySliderValue.set(1.0); // Also reset sensitivity slider
    this.calibrationState.set('idle');
  }

  // Metronome Methods
  toggleMetronome(): void {
    this.isMetronomeOn.update(v => !v);
  }
  
  onBpmChange(event: Event): void {
    this.metronomeBpm.set(parseInt((event.target as HTMLInputElement).value, 10));
  }

  setMetronomeSound(sound: MetronomeSound): void {
    this.metronomeSound.set(sound);
  }
  
  private startMetronomeScheduler(): void {
    if (this.metronomeTimerId === null && this.audioContext) {
      this.nextNoteTime = this.audioContext.currentTime + 0.1;
      this.metronomeTimerId = window.setInterval(() => this.scheduler(), this.lookahead);
    }
  }

  private stopMetronomeScheduler(): void {
    if (this.metronomeTimerId !== null) {
      clearInterval(this.metronomeTimerId);
      this.metronomeTimerId = null;
    }
  }
  
  private scheduler(): void {
    if (!this.audioContext) return;
    while (this.nextNoteTime < this.audioContext.currentTime + this.scheduleAheadTime) {
      this.scheduleBeat(this.nextNoteTime);
      this.nextNoteTime += 60.0 / this.metronomeBpm();
    }
  }

  private scheduleBeat(time: number): void {
    if (!this.audioContext) return;

    // Visual pulse
    const delay = (time - this.audioContext.currentTime) * 1000;
    setTimeout(() => {
      this.beatPulseActive.set(true);
      setTimeout(() => this.beatPulseActive.set(false), 50); // Pulse duration
    }, delay);

    // Audio beat
    const osc = this.audioContext.createOscillator();
    const gain = this.audioContext.createGain();
    osc.connect(gain);
    gain.connect(this.audioContext.destination);

    if (this.metronomeSound() === 'click') {
      osc.type = 'triangle';
      osc.frequency.setValueAtTime(1000, time);
      gain.gain.setValueAtTime(1, time);
      gain.gain.exponentialRampToValueAtTime(0.001, time + 0.05);
    } else { // 'beep'
      osc.type = 'sine';
      osc.frequency.setValueAtTime(660, time);
      gain.gain.setValueAtTime(0.5, time);
      gain.gain.exponentialRampToValueAtTime(0.001, time + 0.1);
    }

    osc.start(time);
    osc.stop(time + 0.1);
  }

  async startCalibration(): Promise<void> {
    if (!this.isListening() || !this.analyser) {
        this.errorMessage.set('Error: Audio not ready for calibration.');
        return;
    }
    this.calibrationState.set('capturing');

    const captureDuration = 3000; // 3 seconds
    const sampleInterval = 100; // ms
    const samples: Float32Array[] = [];
    const rmsSamples: number[] = [];
    const frequencyBinCount = this.analyser.frequencyBinCount;

    const capturePromise = new Promise<void>(resolve => {
        const intervalId = setInterval(() => {
            const freqData = new Float32Array(frequencyBinCount);
            this.analyser!.getFloatFrequencyData(freqData);
            samples.push(freqData);
            
            const timeData = new Float32Array(this.analyser!.fftSize);
            this.analyser!.getFloatTimeDomainData(timeData);
            let rms = 0;
            for (const val of timeData) {
                rms += val * val;
            }
            rmsSamples.push(Math.sqrt(rms / timeData.length));
        }, sampleInterval);

        setTimeout(() => {
            clearInterval(intervalId);
            resolve();
        }, captureDuration);
    });
  
    await capturePromise;

    // Average the samples to create the noise profile
    if (samples.length > 0) {
        const avgProfile = new Float32Array(frequencyBinCount).fill(0);
        for (const sample of samples) {
            for (let i = 0; i < frequencyBinCount; i++) {
                avgProfile[i] += sample[i];
            }
        }
        for (let i = 0; i < frequencyBinCount; i++) {
            avgProfile[i] /= samples.length;
        }
        this.noiseProfile.set(avgProfile);

        const avgRms = rmsSamples.reduce((sum, val) => sum + val, 0) / rmsSamples.length;
        this.calibratedRmsThreshold.set(Math.max(0.005, avgRms * 1.5));
    }

    this.calibrationState.set('complete');
  }


  async startListening(): Promise<void> {
    this.errorMessage.set(null);
    try {
      const stream = await navigator.mediaDevices.getUserMedia({ audio: true });
      this.audioContext = new AudioContext();
      this.analyser = this.audioContext.createAnalyser();
      this.analyser.fftSize = 8192;
      this.analyser.minDecibels = -90;
      this.analyser.maxDecibels = -10;
      this.analyser.smoothingTimeConstant = 0.85;

      this.mediaStreamSource = this.audioContext.createMediaStreamSource(stream);
      this.mediaStreamSource.connect(this.analyser);
      
      this.timeDomainData = new Float32Array(this.analyser.fftSize);
      this.frequencyData = new Float32Array(this.analyser.frequencyBinCount);

      this.isListening.set(true);
      this.midiOutputStatus.set('Listening for MIDI...');
      this.updateAnalysis();
    } catch (err) {
      console.error('Error accessing microphone:', err);
      this.errorMessage.set('Could not access the microphone. Please grant permission and try again.');
      this.isListening.set(false);
    }
  }

  stopListening(): void {
    if (this.animationFrameId) {
      cancelAnimationFrame(this.animationFrameId);
      this.animationFrameId = null;
    }
    this.isMetronomeOn.set(false); // This will trigger the effect to stop the scheduler
    if (this.mediaStreamSource) {
      this.mediaStreamSource.mediaStream.getTracks().forEach(track => track.stop());
    }
    if (this.audioContext) {
      this.audioContext.close();
    }
    this.isListening.set(false);
    this.resetTuner();
    this.detectedChord.set(null);
    this.showCalibrationUI.set(false);
    this.showSettingsUI.set(false);
    this.showMetronomeUI.set(false);
    this.calibrationState.set('idle');
    this.midiOutputStatus.set('...');
    this.lastDetectedMidiNote.set(null);
    this.lastDetectedMidiChord.set(null);
  }

  private resetTuner(): void {
    this.frequency.set(0);
    this.note.set('...');
    this.detune.set(0);
  }

  private updateAnalysis(): void {
    if (!this.analyser || !this.timeDomainData || !this.frequencyData || !this.audioContext) return;

    if (this.isListening()) {
      this.analyser.getFloatTimeDomainData(this.timeDomainData);
      this.analyser.getFloatFrequencyData(this.frequencyData);
      
      const panelIsShowing = this.showCalibrationUI() || this.showSettingsUI() || this.showMetronomeUI();

      if(!panelIsShowing) {
        this.drawVisualization();
      }
      
      const chordInfo = this.updateChordDetection();
      if (chordInfo) {
        this.detectedChord.set(chordInfo);
        this.resetTuner();
        const currentMidiChord = chordInfo.midiNotes;
        if (JSON.stringify(currentMidiChord) !== JSON.stringify(this.lastDetectedMidiChord())) {
          if (this.lastDetectedMidiNote()) this.fireMidiNoteOff(this.lastDetectedMidiNote()!);
          if(this.lastDetectedMidiChord()) this.fireMidiChordOff(this.lastDetectedMidiChord()!);
          this.fireMidiChordOn(currentMidiChord, chordInfo.name);
        }
      } else {
        if (this.detectedChord()) {
          this.fireMidiChordOff(this.lastDetectedMidiChord()!);
          this.detectedChord.set(null);
        }
        const freq = this.autoCorrelate(this.timeDomainData, this.audioContext.sampleRate);
        if (freq !== -1) {
          this.frequency.set(freq);
          const noteData = this.frequencyToNoteInfo(freq);
          this.note.set(noteData.note);
          this.detune.set(noteData.detune);
          const currentMidiNote = this.frequencyToMidi(freq);
          if (currentMidiNote !== this.lastDetectedMidiNote()) {
            if (this.lastDetectedMidiNote()) this.fireMidiNoteOff(this.lastDetectedMidiNote()!);
            this.fireMidiNoteOn(currentMidiNote);
          }
        } else {
          this.resetTuner();
          if (this.lastDetectedMidiNote()) this.fireMidiNoteOff(this.lastDetectedMidiNote()!);
          if(this.lastDetectedMidiChord()) this.fireMidiChordOff(this.lastDetectedMidiChord()!);
        }
      }
    }

    this.animationFrameId = requestAnimationFrame(() => this.updateAnalysis());
  }

  private fireMidiNoteOn(note: number): void {
    this.midiOutputStatus.set(`Note On: ${note} (${this.midiToNoteName(note)})`);
    this.lastDetectedMidiNote.set(note);
    this.lastDetectedMidiChord.set(null);
    console.log('MIDI Event: Note On', note);
  }

  private fireMidiNoteOff(note: number): void {
    this.midiOutputStatus.set(`Note Off: ${note} (${this.midiToNoteName(note)})`);
    this.lastDetectedMidiNote.set(null);
    console.log('MIDI Event: Note Off', note);
  }

  private fireMidiChordOn(notes: number[], name: string): void {
    this.midiOutputStatus.set(`Chord On: [${notes.join(', ')}] (${name})`);
    this.lastDetectedMidiChord.set(notes);
    this.lastDetectedMidiNote.set(null);
    console.log('MIDI Event: Chord On', notes);
  }

  private fireMidiChordOff(notes: number[]): void {
    this.midiOutputStatus.set(`Chord Off: [${notes.join(', ')}]`);
    this.lastDetectedMidiChord.set(null);
    console.log('MIDI Event: Chord Off', notes);
  }
  
  private updateChordDetection(): ChordInfo | null {
    if (!this.frequencyData || !this.audioContext || !this.analyser) return null;
    
    const peaks = this.findFrequencyPeaks(this.frequencyData, this.audioContext.sampleRate, this.analyser.fftSize);
    if (peaks.length < 3) return null;

    const notes = [...new Set(peaks.map(freq => this.frequencyToMidi(freq)))];
    if (notes.length < 3) return null;

    return this.recognizeChord(notes);
  }

  private findFrequencyPeaks(data: Float32Array, sampleRate: number, fftSize: number): number[] {
      const peaks = [];
      const peakThreshold = -60; // dB minimum loudness
      const noiseProfile = this.noiseProfile();
      const requiredHeadroom = 6; // 6 dB

      for (let i = 1; i < data.length - 1; i++) {
          const isPeak = data[i] > data[i - 1] && data[i] > data[i + 1] && data[i] > peakThreshold;
          if (isPeak) {
              const noiseFloor = noiseProfile ? noiseProfile[i] + requiredHeadroom : -Infinity;
              if (data[i] > noiseFloor) {
                  const freq = i * sampleRate / fftSize;
                  peaks.push(freq);
              }
          }
      }
      return peaks;
  }

  private recognizeChord(notes: number[]): ChordInfo | null {
    notes.sort((a, b) => a - b);
    
    for (let i = 0; i < notes.length; i++) {
        const rootNote = notes[i];
        const intervals = notes.map(note => (note - rootNote + 12) % 12).sort((a,b)=> a-b);
        const uniqueIntervals = [...new Set(intervals)];

        for (const chordName in this.CHORD_DEFINITIONS) {
            const chordIntervals = this.CHORD_DEFINITIONS[chordName];
            if (chordIntervals.length <= uniqueIntervals.length) {
                const isMatch = chordIntervals.every(interval => uniqueIntervals.includes(interval));
                if (isMatch) {
                    return {
                      name: this.NOTE_STRINGS[rootNote % 12] + ' ' + chordName,
                      midiNotes: notes.sort((a,b) => a-b)
                    };
                }
            }
        }
    }
    return null;
  }

  private drawVisualization(): void {
    if (this.visualizationMode() === 'waveform') {
      this.drawWaveformCurve();
    } else {
      this.drawSpectrum();
    }
  }

  private drawWaveformCurve(): void {
    if (!this.canvasContext || !this._visualizationCanvas || !this.timeDomainData) return;

    const canvas = this._visualizationCanvas.nativeElement;
    const canvasCtx = this.canvasContext;
    const bufferLength = this.analyser!.fftSize;

    canvasCtx.fillStyle = '#1f2937';
    canvasCtx.fillRect(0, 0, canvas.width, canvas.height);
    canvasCtx.lineWidth = 2;
    canvasCtx.strokeStyle = '#22d3ee'; // cyan-400
    canvasCtx.beginPath();
    const sliceWidth = canvas.width * 1.0 / bufferLength;
    let x = 0;

    for (let i = 0; i < bufferLength; i++) {
        const v = this.timeDomainData[i];
        const y = canvas.height / 2 + v * canvas.height / 2;

        if (i === 0) canvasCtx.moveTo(x, y);
        else canvasCtx.lineTo(x, y);
        x += sliceWidth;
    }

    canvasCtx.lineTo(canvas.width, canvas.height / 2);
    canvasCtx.stroke();
  }

  private drawSpectrum(): void {
    if (!this.canvasContext || !this._visualizationCanvas || !this.frequencyData || !this.analyser) return;

    const canvas = this._visualizationCanvas.nativeElement;
    const canvasCtx = this.canvasContext;
    const bufferLength = this.analyser.frequencyBinCount;

    canvasCtx.fillStyle = '#1f2937';
    canvasCtx.fillRect(0, 0, canvas.width, canvas.height);

    const barWidth = (canvas.width / bufferLength) * 1.5;
    let x = 0;
    const minDb = this.analyser.minDecibels;
    const maxDb = this.analyser.maxDecibels;
    const dbRange = maxDb - minDb;

    for (let i = 0; i < bufferLength; i++) {
        const dbValue = this.frequencyData[i];
        const normalizedHeight = (dbValue - minDb) / dbRange;
        const barHeight = Math.max(0, normalizedHeight * canvas.height);

        const gradient = canvasCtx.createLinearGradient(0, canvas.height, 0, canvas.height - barHeight);
        gradient.addColorStop(0, '#22d3ee'); // cyan-400
        gradient.addColorStop(1, '#a5f3fc'); // cyan-200

        canvasCtx.fillStyle = gradient;
        canvasCtx.fillRect(x, canvas.height - barHeight, barWidth, barHeight);
        x += barWidth;
    }
  }

  private frequencyToMidi(freq: number): number {
    return Math.round(69 + 12 * Math.log2(freq / 440));
  }

  private midiToNoteName(midi: number): string {
    const noteIndex = midi % 12;
    const octave = Math.floor(midi / 12) - 1;
    return this.NOTE_STRINGS[noteIndex] + octave;
  }

  private frequencyToNoteInfo(freq: number): { note: string; detune: number } {
    const noteNum = 12 * (Math.log(freq / 440) / Math.log(2));
    const roundedNoteNum = Math.round(noteNum);
    const detune = (noteNum - roundedNoteNum) * 100;
    
    const noteIndex = (roundedNoteNum + 69) % 12;
    if (noteIndex < 0) return { note: '...', detune: 0};
    const octave = Math.floor((roundedNoteNum + 69) / 12);
    
    const note = this.NOTE_STRINGS[noteIndex] + octave;

    return { note, detune };
  }

  private autoCorrelate(buffer: Float32Array, sampleRate: number): number {
    const SIZE = buffer.length;
    let rms = 0;

    for (let i = 0; i < SIZE; i++) {
        const val = buffer[i];
        rms += val * val;
    }
    rms = Math.sqrt(rms / SIZE);
    if (rms < this.effectiveRmsThreshold()) return -1; // not enough signal

    let r1 = 0;
    let r2 = SIZE - 1;
    const thres = 0.2;
    for (let i = 0; i < SIZE / 2; i++) {
        if (Math.abs(buffer[i]) < thres) {
            r1 = i;
            break;
        }
    }
    for (let i = 1; i < SIZE / 2; i++) {
        if (Math.abs(buffer[SIZE - i]) < thres) {
            r2 = SIZE - i;
            break;
        }
    }

    const bufferSlice = buffer.slice(r1, r2);
    const SIZESlice = bufferSlice.length;
    const c = new Array(SIZESlice).fill(0);

    for (let i = 0; i < SIZESlice; i++) {
        for (let j = 0; j < SIZESlice - i; j++) {
            c[i] = c[i] + bufferSlice[j] * bufferSlice[j + i];
        }
    }

    let d = 0;
    while (d < c.length && c[d] > c[d + 1]) {
        d++;
    }

    let maxval = -1;
    let maxpos = -1;
    for (let i = d; i < SIZESlice; i++) {
        if (c[i] > maxval) {
            maxval = c[i];
            maxpos = i;
        }
    }

    let T0 = maxpos;
    if(T0 < 0 || T0 >= SIZESlice) return -1;
    
    const x1 = c[T0 - 1];
    const x2 = c[T0];
    const x3 = c[T0 + 1];
    const a = (x1 + x3 - 2 * x2) / 2;
    const b = (x3 - x1) / 2;
    if (a) {
        T0 = T0 - b / (2 * a);
    }

    if (T0 === 0) return -1;
    
    return sampleRate / T0;
  }

  ngOnDestroy(): void {
    this.stopListening();
  }
}
