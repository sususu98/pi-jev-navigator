import { DispatchDecision } from '../types.js';

export class TailInjector {
  /**
   * Format the dispatch decision into a compact, high-signal tail context block
   */
  public formatTailGuidance(decision: DispatchDecision): string {
    if (decision.bypassed) return '';
    const contentLines: string[] = [];

    if (decision.targetFiles && decision.targetFiles.length > 0) {
      contentLines.push(`• Target Files:`);
      for (const file of decision.targetFiles) {
        contentLines.push(`  - ${file}`);
      }
    } else if (decision.targetSubsystems && decision.targetSubsystems.length > 0) {
      contentLines.push(`• Target Subsystem: \`${decision.targetSubsystems.join(', ')}\``);
    }

    const skills = decision.activatedSkills ?? (decision.activatedSkill
      ? [{ name: decision.activatedSkill, path: decision.activatedSkillPath }] : []);
    for (const skill of skills) {
      contentLines.push(`• Recommended SOP Skill: \`${skill.name}\``);
      if (skill.path) {
        contentLines.push(`  Read the complete SKILL.md before following this SOP: ${JSON.stringify(skill.path)}`);
      }
    }

    if (decision.safetyRules && decision.safetyRules.length > 0) {
      contentLines.push(`• Enforced Constraint: ${decision.safetyRules.join('; ')}`);
    }

    const activeGuards = decision.activatedMemoryGuards || (decision.activatedMemoryGuard ? [decision.activatedMemoryGuard] : []);
    if (activeGuards.length > 0) {
      contentLines.push(`• Active Memory Guard:`);
      for (const g of activeGuards) {
        contentLines.push(`  [${g.category}] ${g.summary}${g.summary.includes(g.rule) ? '' : '\n  ' + g.rule}`);
      }
    }

    if (contentLines.length === 0) return '';
    return [
      '\n\n---',
      '[System One Navigation Context | Powered by TypeSafe Jev]',
      ...contentLines,
      '---',
    ].join('\n');
  }

  /** @deprecated Rendered system instructions must never be pruned. Kept as a
   * no-op for API compatibility; native catalog policy is fixed by the runtime.
   */
  public pruneSystemPromptSkills(systemPrompt: string, _activatedSkillName?: string): string {
    return systemPrompt;
  }

  /**
   * Append guidance to user prompt safely without mutating system prompt
   */
  public injectToPrompt(originalPrompt: string, decision: DispatchDecision): string {
    const guidance = this.formatTailGuidance(decision);
    return `${originalPrompt}${guidance}`;
  }
}
