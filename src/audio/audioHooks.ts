import type { EventBus } from '../core/events';
import type { SoundEngine } from './soundEngine';

/**
 * Subscribes the procedural SoundEngine to gameplay events.
 * Returns a single cleanup function that removes every listener.
 */
export function bindAudioHooks(events: EventBus, sound: SoundEngine): () => void {
  const unsubscribers: Array<() => void> = [];

  const resetBossAudio = (): void => {
    sound.stopLeatherTension();
    sound.setPhase2Intensity(false);
  };

  unsubscribers.push(
    events.on('HEAL_START', () => {
      sound.playEstusGulp();
    }),
  );

  unsubscribers.push(
    events.on('HEAL_APPLIED', () => {
      sound.playHealChime();
    }),
  );

  unsubscribers.push(
    events.on('PLAYER_SWING', (payload) => {
      const heavy = payload.kind === 'heavy';
      if (payload.weaponId === 'hammer') {
        sound.playHammerSwing(heavy);
      } else {
        sound.playSwordWhoosh(heavy, payload.comboIndex);
      }
    }),
  );

  unsubscribers.push(
    events.on('PLAYER_ROLL', () => {
      sound.playRoll();
    }),
  );

  unsubscribers.push(
    events.on('PLAYER_FOOTSTEP', (payload) => {
      sound.playFootstep(payload.sprinting);
    }),
  );

  unsubscribers.push(
    events.on('HIT_LANDED', (payload) => {
      const heavy =
        payload.payload.isHeavy === true || payload.payload.weaponId === 'hammer';
      const variant = payload.payload.weaponId === 'hammer' ? 'hammer' : 'sword';
      sound.playHitImpact(heavy, variant);
    }),
  );

  unsubscribers.push(
    events.on('PLAYER_DAMAGED', (payload) => {
      const heavy = payload.isHeavy === true || payload.amount >= 35;
      sound.playHitImpact(heavy, 'player');
    }),
  );

  unsubscribers.push(
    events.on('SHIELD_BLOCKED', () => {
      sound.playShieldClang(false);
    }),
  );

  unsubscribers.push(
    events.on('SHIELD_BROKEN', () => {
      sound.playShieldClang(true);
    }),
  );

  unsubscribers.push(
    events.on('BOSS_PHASE_2', () => {
      sound.setPhase2Intensity(true);
      sound.playBossPhase2();
    }),
  );

  unsubscribers.push(
    events.on('BOSS_PHASE_2_BLAST', () => {
      sound.playBossPhase2Blast();
    }),
  );

  unsubscribers.push(
    events.on('BOSS_FIST_SWING', (payload) => {
      sound.playBossFistSwing(payload.isHeavy);
    }),
  );

  unsubscribers.push(
    events.on('BOSS_CLEAVER_SLAM', () => {
      sound.playBossCleaverSlam();
    }),
  );

  unsubscribers.push(
    events.on('BOSS_BACKSTEP', () => {
      sound.playBossBackstep();
    }),
  );

  unsubscribers.push(
    events.on('BOSS_MAGIC_CAST', (payload) => {
      sound.playBossMagicCast(payload.kind);
    }),
  );

  unsubscribers.push(
    events.on('BOSS_MAGIC_SPEAR_FIRE', () => {
      sound.playBossSpearFire();
    }),
  );

  unsubscribers.push(
    events.on('BOSS_MAGIC_PILLAR_ERUPT', () => {
      sound.playBossPillarErupt();
    }),
  );

  unsubscribers.push(
    events.on('BOSS_BELT_HOLD_START', (payload) => {
      sound.playLeatherTension(payload.holdSec);
    }),
  );

  unsubscribers.push(
    events.on('BOSS_BELT_SNAP_TELL', () => {
      sound.stopLeatherTension();
      sound.playBeltSnapTell();
    }),
  );

  unsubscribers.push(
    events.on('BOSS_BELT_STRIKE', (payload) => {
      sound.stopLeatherTension();
      sound.playBeltStrike(payload.isReverse);
    }),
  );

  unsubscribers.push(
    events.on('BOSS_HEAL_PUNISH_TRIGGERED', () => {
      sound.playHealPunishAlert();
    }),
  );

  unsubscribers.push(
    events.on('BOSS_STAGGERED', () => {
      sound.stopLeatherTension();
      sound.playStaggerBreak();
    }),
  );

  unsubscribers.push(
    events.on('BOSS_DEFEATED', () => {
      resetBossAudio();
      sound.playVictory();
    }),
  );

  unsubscribers.push(
    events.on('PLAYER_DIED', () => {
      resetBossAudio();
      sound.playPlayerDied();
    }),
  );

  unsubscribers.push(
    events.on('BONFIRE_REST', () => {
      sound.playBonfireRest();
    }),
  );

  unsubscribers.push(
    events.on('FOG_ENTERED', () => {
      sound.playFogEnter();
    }),
  );

  unsubscribers.push(
    events.on('WORLD_RESET', () => {
      resetBossAudio();
    }),
  );

  unsubscribers.push(
    events.on('PROP_DESTROYED', () => {
      sound.playPropBreak();
    }),
  );

  unsubscribers.push(
    events.on('SUMMONER_RITUAL', () => {
      sound.playSummonRitual();
    }),
  );

  unsubscribers.push(
    events.on('PHANTOM_APPEAR', () => {
      sound.playPhantomAppear();
    }),
  );

  unsubscribers.push(
    events.on('EXECUTION_DASH_GRAB', () => {
      sound.playExecutionDashGrab();
    }),
  );

  unsubscribers.push(
    events.on('EXECUTION_CLEAVE', () => {
      sound.playExecutionCleave();
    }),
  );

  return () => {
    for (const unsubscribe of unsubscribers) {
      unsubscribe();
    }
    unsubscribers.length = 0;
  };
}
