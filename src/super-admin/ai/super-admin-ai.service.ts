import {
  Injectable,
  InternalServerErrorException,
  Logger,
} from '@nestjs/common';
import { ConfigService } from '@nestjs/config';
import OpenAI from 'openai';
import { businessYmd } from '../../common/business-date';
import { PrismaService } from '../../database/prisma.service';
import { SuperAdminAccessService } from '../access/super-admin-access.service';
import {
  SuperAdminAiChatRequestDto,
  SuperAdminAiChatResponseDto,
} from '../dto/super-admin-ai.dto';
import { SuperAdminAiExecutors } from './super-admin-ai-executors';
import {
  SUPER_ADMIN_AI_TOOLS,
  safeJsonStringify,
} from './super-admin-ai-tools';

const MAX_TOOL_ROUNDS = 5;

@Injectable()
export class SuperAdminAiService {
  private readonly logger = new Logger(SuperAdminAiService.name);
  private readonly openai: OpenAI | null = null;
  private readonly modelName: string;

  constructor(
    private readonly prisma: PrismaService,
    private readonly configService: ConfigService,
    private readonly access: SuperAdminAccessService,
    private readonly executors: SuperAdminAiExecutors,
  ) {
    const apiKey =
      this.configService.get<string>('OPENAI_API_KEY', { infer: true }) ||
      process.env.OPENAI_API_KEY;

    if (apiKey && apiKey.trim() !== '') {
      this.openai = new OpenAI({ apiKey: apiKey.trim() });
    } else {
      this.logger.warn(
        'OPENAI_API_KEY is not configured. Super Admin AI will return setup guidance.',
      );
    }

    this.modelName =
      this.configService.get<string>('OPENAI_MODEL', { infer: true }) ||
      process.env.OPENAI_MODEL ||
      'gpt-4o-mini';
  }

  async chat(
    userId: string,
    dto: SuperAdminAiChatRequestDto,
    clientOverride?: OpenAI,
  ): Promise<SuperAdminAiChatResponseDto> {
    await this.access.verifySuperAdminAccess(userId);

    const client = clientOverride ?? this.openai;
    if (!client) {
      return {
        reply:
          'OpenAI API key is not configured on this server. Add `OPENAI_API_KEY` to your backend environment to activate Super Admin AI.',
        toolsUsed: [],
        toolRounds: 0,
      };
    }

    let focusedTenantLabel = 'All Restaurants (Platform-Wide)';
    if (dto.tenantId) {
      const t = await this.prisma.tenant.findUnique({
        where: { id: dto.tenantId },
        select: { id: true, displayName: true, status: true },
      });
      if (t) {
        focusedTenantLabel = `${t.displayName} (tenantId: ${t.id}, status: ${t.status})`;
      }
    }

    const today = businessYmd();
    const systemPrompt = `
You are the Read-Only Super Admin Platform AI Analyst for Restorch OS (multi-tenant Ethiopian restaurant & hotel POS platform).
Current business date (Africa/Addis_Ababa): ${today}.
Active UI restaurant filter: ${focusedTenantLabel}.

CRITICAL SECURITY & BEHAVIOR RULES:
1. You have READ-ONLY database access through your function-calling tools. Never claim to edit, delete, or create anything in the database.
2. NEVER invent figures, restaurant names, staff names, or audit events. Always inspect live data with the appropriate tool(s) first.
3. When the user names a restaurant (e.g., "Abebe", "Mama's Kitchen"), resolve it via find_restaurants first (or pass its tenantId if provided by the active filter), then call sales / mismatch / audit tools.
4. For mismatch or Cash vs Telebirr questions: call get_payment_and_mismatch_audit to return the exact ETB split (Cash, Telebirr, CBE, CBE Birr, Dashen, Awash, BOA, Other) AND check cashierVariance, undroppedWaiterCash, pending/suspicious transfers, cashDropDisputes, and billReopenRequests.
5. For "who created / changed / deleted something" or log questions: call get_audit_and_creation_logs (and get_cash_and_inventory_ledger_logs when stock or cash movements are involved).
6. Format money cleanly in ETB (e.g. ETB 12,450.00). Use concise headings, bullet points, and Markdown tables when comparing branches, payment channels, or log rows.
7. If an API call returns zero rows or an ambiguity (e.g. two restaurants match the same partial name), clearly report what was found and ask the user to confirm.
`.trim();

    const messages: OpenAI.ChatCompletionMessageParam[] = [
      { role: 'system', content: systemPrompt },
      ...(dto.history || []).slice(-12).map((h) => ({
        role: h.role,
        content: h.content,
      })),
      { role: 'user', content: dto.message },
    ];

    const toolsUsed: string[] = [];
    let rounds = 0;

    try {
      while (rounds < MAX_TOOL_ROUNDS) {
        const completion = await client.chat.completions.create({
          model: this.modelName,
          temperature: 0.15,
          messages,
          tools: SUPER_ADMIN_AI_TOOLS,
          tool_choice: 'auto',
        });

        const assistantMsg = completion.choices[0]?.message;
        if (!assistantMsg?.tool_calls?.length) {
          return {
            reply:
              assistantMsg?.content?.trim() ||
              'I finished checking the platform data.',
            toolsUsed: [...new Set(toolsUsed)],
            toolRounds: rounds,
          };
        }

        rounds += 1;
        messages.push(assistantMsg);

        const fnCalls = assistantMsg.tool_calls.filter(
          (tc): tc is Extract<typeof tc, { type: 'function' }> =>
            tc.type === 'function',
        );

        const results = await Promise.all(
          fnCalls.map(async (tc) => {
            const fnName = tc.function.name;
            toolsUsed.push(fnName);
            let parsedArgs: Record<string, unknown> = {};
            try {
              parsedArgs = JSON.parse(tc.function.arguments || '{}');
            } catch {
              parsedArgs = {};
            }
            if (dto.tenantId && !parsedArgs.tenantId && fnName !== 'find_restaurants' && fnName !== 'get_platform_daily_summary') {
              parsedArgs.tenantId = dto.tenantId;
            }
            try {
              const output = await this.executors.executeTool(fnName, parsedArgs);
              return { id: tc.id, content: safeJsonStringify(output) };
            } catch (err) {
              const msg = err instanceof Error ? err.message : String(err);
              return {
                id: tc.id,
                content: safeJsonStringify({ error: msg }),
              };
            }
          }),
        );

        for (const res of results) {
          messages.push({
            role: 'tool',
            tool_call_id: res.id,
            content: res.content,
          });
        }
      }

      // Final synthesis turn if max tool rounds were reached
      const finalTurn = await client.chat.completions.create({
        model: this.modelName,
        temperature: 0.2,
        messages,
      });

      return {
        reply:
          finalTurn.choices[0]?.message?.content?.trim() ||
          'Platform inspection complete.',
        toolsUsed: [...new Set(toolsUsed)],
        toolRounds: rounds,
      };
    } catch (err: unknown) {
      const msg = err instanceof Error ? err.message : String(err);
      this.logger.error(`SuperAdminAiService failure: ${msg}`);
      throw new InternalServerErrorException(
        `Failed to complete Super Admin AI query: ${msg}`,
      );
    }
  }
}
