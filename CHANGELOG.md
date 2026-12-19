# Changelog

Registro das alterações relevantes do backend. Toda mudança de rota, contrato,
permissão, banco, produção ou auditoria deve ser adicionada aqui.

## [0.24.1] - 2026-12-19

- **Segurança & Dependências (`bun.lock`, `src/router/private/NF/create/createNf.pdf.ts`):**
  - Atualizado `semver` (`7.8.5 → 7.8.6`) via `bun audit fix`.
  - Extraída `validateNfPdfText` com suporte multi-documento (NFS-e Nacional, NF-e/DANFE, CT-e/DACTE, NFC-e/DANFC-e, NF3e/NFCom), mantendo validação antifraude estrita sobre número, chave de acesso (44/50 chars), data de emissão e valor total.
- **Fuso horário no Fluxo de Caixa (`src/database/tables/finance/finance.reports.ts`):**
  - Corrigidos os limites de consulta (`-03:00`) e o agrupamento de `settledAt` via `getBrazilTodayIso` (`America/Sao_Paulo`) para evitar deslocamento de baixas feitas após as 21h BRT.
- **Clean Code, Modularização & Higiene do Repositório:**
  - Eliminadas todas as 39 ocorrências de `: any`/`as any` em `src/` (`src/lib/errors.ts`, `AnyPgColumn` no `schema.ts`, controllers tipados com `unknown`), todos os 12 `console.log` (migrados para `appLogger` Pino em `src/config/logger.ts`) e o warning `[FSTDEP023]` do Fastify (`AppLogController extends LogController` em `src/app.ts`).
  - Renomeado `type.repository,.ts` → `type.repository.ts` e extraídos `finance.serializers.ts` e `finance.reports.ts` a partir de `finance.repository.ts`.
  - Documentação interna `.md` movida para `docs/` ignorada no `.gitignore` (mantendo apenas `README.md`, `CHANGELOG.md` e `docs/index.html` no repositório).

## [0.24.0] - 2026-12-14

- **Somatório SQL real dos títulos filtrados em `GET /finance/entries` (`src/database/tables/finance/finance.repository.ts`, `src/router/private/finance/finance.schemas.ts`):**
  - A mesma query SQL de `COUNT(*)` passa a retornar `summary: { totalNetCents, totalOpenCents }` sobre o `WHERE` completo da busca/filtro, permitindo exibir os totais reais de todas as páginas mesmo quando a tabela estiver paginada.
- **Catálogo geral de 45 tipos de NF + ordenação alfabética (`src/lib/defaultNfTypes.ts`, `src/database/seed.ts`, `src/database/tables/type/type.repository,.ts`):**
  - Adicionado catálogo `DEFAULT_NF_TYPES` (45 tipos abrangendo NFS-e, NF-e, NFA-e, NFC-e/SAT, CT-e/MDF-e, NF3e/NFCom/utilidades, NFP-e, locações, notas de débito/crédito, RPA e Invoice), preservando `Serviço Prestado` e `Aquisição de Material`.
  - `TypeRepository.findAll()` e `findActives()` ordenados por `asc(type.name)`.
- **Testes automatizados (`src/tests/security.test.ts`, `src/tests/finance.test.ts`):**
  - Validação dos 45 tipos contra `createTypeSchema`, unicidade e `buildSafeNfArchivePath`, e validação de `summary` cross-page em `GET /finance/entries`.

## [0.23.0] - 2026-12-13

- **Parcelamento e quitação retroativa no commit em lote (`src/router/private/finance/finance.schemas.ts`, `src/database/tables/finance/finance.repository.ts`):**
  - `importCommitEntrySchema` e `importEntriesBatch` passam a suportar `totalInstallments` (`1..60`), `installmentDueDay`, `installmentValueMode` (`installment | total`) e `preSettlement` para parcelas anteriores já quitadas (com ou sem atraso/juros).
  - Geração do grupo `installmentGroupId`, limpeza automática de sufixo `X/Y` na descrição, acumulação segura em `BigInt` (`centsToSafeNumber` contra overflow monetário) e teto de `1.000` lançamentos expandidos por lote.
- **Filtros SQL reais de valor e ordenação em `GET /finance/entries` (`src/router/private/finance/finance.schemas.ts`, `src/database/tables/finance/finance.repository.ts`):**
  - Adicionados parâmetros validados `minAmountCents`, `maxAmountCents` (teto `900_000_000_000_000`) e `sortBy` (`default`, `due_asc`, `due_desc`, `amount_desc`, `amount_asc`, `open_desc`) executados no PostgreSQL antes do `COUNT(*)` e da paginação `LIMIT/OFFSET`.
- **Testes de segurança e integração (`src/tests/finance.test.ts`, `src/tests/financeImport.test.ts`):**
  - Cobertura para filtro/ordenação cross-page no PostgreSQL, bloqueio de SQL injection em `sortBy`, overflow de `BIGINT`, quitação retroativa em parcelas futuras, estouro do teto de `1.000` lançamentos e overflow `amountCents × totalInstallments` (`82 pass, 0 fail`).

## [0.22.0] - 2026-12-13

- **Importação em lote via Planilha `.xlsx` / `.csv` e Fatura Nubank (`src/lib/finance/xlsxImport.ts`, `src/lib/finance/csvImport.ts`, `src/router/private/finance/financeImport.controller.ts`, `src/database/tables/finance/finance.repository.ts`):**
  - Novos endpoints `GET /finance/entries-import/template`, `POST /finance/entries-import/preview` e `POST /finance/entries-import/commit` restritos a `company_admin` e `finance`, com pré-validação completa e commit transacional idempotente via `Idempotency-Key`.
  - Geração nativa OOXML `.xlsx` com 2 abas (`Lancamentos` com colunas `A–J` reais na linha 1 entre `OBRIGATORIO` e `OPCIONAL`; `Instrucoes_e_Codigos` com categorias e centros de custo ativos do próprio tenant) com headers `Cache-Control: private, no-store` e `X-Content-Type-Options: nosniff`.
  - Leitura híbrida de `.xlsx` (sem dependências externas, suporte a datas seriais e sharedStrings) e `.csv` (padrão PFM ou fatura Nubank `date,title,amount`), com limite de 2 MB / 500 linhas.
- **Defesa contra ataques via arquivos e isolamento multi-tenant (`src/lib/finance/xlsxImport.ts`, `src/tests/financeImport.test.ts`):**
  - Bloqueio de Zip-Bomb (`<= 200` entradas ZIP, `<= 5 MB` por entrada, `<= 10 MB` descompactados), declarações XML `<!DOCTYPE>`/`<!ENTITY>` (XXE) e `Zip-Slip` (`..`, `/`, `\`, byte NUL), além de neutralização de Formula Injection no CSV e validação cross-tenant de categorias/centros no commit.
  - Nova suíte `src/tests/financeImport.test.ts` cobrindo formato, round-trip, anti-vazamento, IDOR e ataques de arquivo (`79 pass, 0 fail`).

## [0.21.1] - 2026-12-13

- **Ajuste de Rate Limit (`src/policies/rateLimit.ts`):**
  - Elevados os limites padrão/operacionais (`default` e `standard` de `60` para `240` req/min; `advanced` de `120` para `300` req/min) mantendo os perfis `sensitive` (`10/min`) e `auth` (`15/min`) restritos para evitar bloqueios `HTTP 429` em sequências rápidas de cancelamento ou baixa no Financeiro.
- **Filtro `excludeCancelled` na listagem de títulos (`src/router/private/finance/finance.schemas.ts`, `src/database/tables/finance/finance.repository.ts`):**
  - Adicionado parâmetro `excludeCancelled=true|false` em `GET /finance/entries` para ocultar títulos cancelados por padrão na tela sem impedir consultas explícitas com `status=cancelled` ou exibição opcional pelo usuário.

## [0.21.0] - 2026-12-13

- **Comprovantes & Prestação de Contas (`src/router/private/receipts/`, `src/lib/fileMagic.ts`, `src/lib/zipBuilder.ts`, `src/lib/archivePath.ts`):**
  - Adicionados endpoints CRUD de comprovantes de despesas (`fuel`, `meals`, `transport`, `lodging`, `supplies`, `maintenance`, `other`), upload multipart validado por magic-bytes (JPEG/PNG/WEBP/PDF), preview com cabeçalho `Cache-Control: no-store`, exportação CSV, geração de Pacote ZIP (`STORE` + CRC-32) com planilhas/anexos e conversão em 1 clique para título a pagar (`POST /receipts/:id/to-financial-entry`).
- **Boletos PDF & Régua Automática de Cobrança (`src/router/private/finance/financeReminders.controller.ts`, `src/lib/finance/billingReminders.ts`):**
  - Suporte a anexo de boleto em PDF + linha digitável por título a receber, disparo automático periódico em dias úteis (`D-20, D-10, D-5, D-3, D-2, D-1, D0` e dias pós-vencimento), trava de idempotência diária/por estágio (`billing_reminder_logs`), encerramento automático na baixa total do título e endpoint de disparo manual imediato.
- **Pré-quitação de parcelas retroativas (`src/router/private/finance/`):**
  - Suporte no lançamento parcelado (`CREATE`) para detectar parcelas anteriores à data de criação e pré-quitar individualmente ou em lote (inclusive com registro de pagamento em atraso e juros/multa) antes de manter as futuras em aberto.
- **SMTP próprio separado e opcional para Cobranças (`src/router/private/companies/`, `src/lib/finance/billingReminders.ts`, `src/config/logger.ts`):**
  - Endpoints `PUT /companies/me/smtp`, `POST /companies/me/smtp/test` e `DELETE /companies/me/smtp` passam a suportar `purpose: "default" | "billing"` com `AAD` AES-256-GCM separado, trilha de auditoria LGPD, redação Pino (`*.billingSmtp*`) e limpeza automática na desativação; disparos de cobrança priorizam `billingSmtp*` com fallback para `smtp*` e SMTP da plataforma.
- **Migration `0025` e testes (`drizzle/0025_expense_receipts_and_billing_reminders.sql`, `src/tests/receiptsAndReminders.test.ts`):**
  - Criação idempotente de `expense_receipts`, `billing_reminder_logs`, colunas de boleto/régua em `financial_entries` e colunas `billing_smtp_*` em `companies`, acompanhada de suíte de testes de integração.

## [0.19.3] - 2026-12-10

- **Chave de acesso NFS-e/DANFSe v2.0 alfanumérica (`src/router/private/NF/nf.schemas.ts`, `create/createNf.pdf.ts`, `create/createNf.usecase.ts`):**
  - Atualizado `nfAccessKeySchema` para aceitar chaves alfanuméricas de `44` ou `50` caracteres (`[A-Za-z0-9]`).
  - Atualizado o extrator/validador de PDF (`createNf.pdf.ts`) e a normalização no cadastro (`createNf.usecase.ts`) para capturar integralmente chaves alfanuméricas (ex.: sufixos como `...HWO0` na DANFSe v2.0), normalizando para maiúsculas na comparação e persistência.
- **Testes (`src/tests/security.test.ts`):**
  - Adicionada cobertura para chaves alfanuméricas de `44` e `50` caracteres e rejeição de chaves truncadas (`46` dígitos) ou com símbolos.

## [0.19.2] - 2026-12-09

- **Preservação de vínculo de Espaço Pessoal (CPF) ao editar empresa de usuário (`src/router/private/companies/companies.usecase.ts`):**
  - `usecaseUpdateCompanyUser` passa a remover apenas vínculos não pessoais (`notInArray` sobre `account_type = 'personal'`) e evitar duplicidade ao atualizar `user_companies`, impedindo que a troca de empresa PJ remova o acesso ao espaço pessoal do usuário.
- **Testes (`src/tests/personalAccount.test.ts`):**
  - Adicionado teste de integração validando a troca de empresa PJ via `PATCH /companies/users/:id` com preservação integral do vínculo `personal` em `user_companies` e `GET /companies/me`.

## [0.19.1] - 2026-12-08

- **Hardening de autenticação pré-validação (`src/router/private/**`):**
  - Movido `authMiddleware` de `preHandler` para `onRequest` em todas as rotas privadas, garantindo que requisições sem token válido recebam `HTTP 401` antes do parsing/validação de schema Zod e evitando exposição de mensagens de validação para chamadas anônimas.
- **Correção de CORS para endpoints SMTP (`src/policies/cors.ts`):**
  - Adicionados os métodos `PUT` e `DELETE` em `corsOptions.methods` (`GET`, `POST`, `PUT`, `PATCH`, `DELETE`), liberando o preflight cross-origin para `PUT /companies/me/smtp` e `DELETE /companies/me/smtp`.
- **Testes (`src/tests/personalAccount.test.ts`):**
  - Adicionada cobertura garantindo `401` pré-validação em `PUT /companies/me/smtp` anônimo com payload inválido e preflight CORS (`OPTIONS`) com `PUT` e `DELETE`.

## [0.19.0] - 2026-12-08

- **SMTP próprio opcional por empresa para envio automatizado de NF/cobrança (`src/router/private/companies/`, `src/lib/nodemailer/`):**
  - Adicionados os endpoints `PUT /companies/me/smtp`, `POST /companies/me/smtp/test` e `DELETE /companies/me/smtp`, restritos a `company_admin` em contas PJ (`business`), com bloqueio de contas pessoais (`personal`), confirmação obrigatória de `currentPassword`, aceite explícito de conta dedicada de envio e rate limiting `sensitive`.
  - Mantido o texto-base do e-mail de Nota Fiscal travado na plataforma (`buildNfEmailContent`, proteção anti-phishing) e o envio de OTP/solicitações de cadastro exclusivamente pelo SMTP da plataforma.
  - Adicionado catálogo fechado anti-SSRF com 8 provedores homologados (`src/lib/nodemailer/smtpProviders.ts`: `hostinger`, `locaweb`, `kinghost`, `zoho`, `gmail`, `outlook`, `uol`, `terra`), exigindo `TLSv1.2+`, `rejectUnauthorized: true` e timeouts estritos, com encerramento do transporte efêmero em bloco `finally`.
- **Criptografia AES-256-GCM em repouso e rotação de chaves (`src/lib/crypto/secrets.ts`):**
  - Senha SMTP armazenada cifrada com AES-256-GCM, IV aleatório de 12 bytes, tag de autenticação de 16 bytes, AAD vinculada ao tenant (`${companyId}:smtp_pass`), suporte a versão/rotação de chave (`SMTP_ENCRYPTION_KEY_ID` + `SMTP_ENCRYPTION_KEY_PREVIOUS`) e modo fail-closed (`SMTP_ENCRYPTION_NOT_CONFIGURED`).
- **Migration `0024`, auditoria, redação de logs e LGPD (`drizzle/0024_company_smtp_credentials.sql`, `src/config/logger.ts`, `src/lib/lgpd/`):**
  - Adicionadas as colunas `smtp_provider`, `smtp_user`, `smtp_pass_encrypted`, `smtp_pass_iv`, `smtp_pass_tag`, `smtp_key_id` e `smtp_updated_at` em `companies`, além de `sharedRedact` no Pino, projeção explícita de colunas em `system.usecase.ts` e limpeza automática ao desativar matriz/filial ou na rotina de retenção (`scrubbedInactiveCompanySmtp`).
  - Atualizadas `LEGAL_TERMS_VERSION` e `LEGAL_PRIVACY_VERSION` para `2026-12-08-v3` (incluindo adequação UE via Res. CD/ANPD nº 32/2026 e cobertura de SMTP opcional por tenant) e atualizado `SECURITY.md`.
- **Testes (`src/tests/security.test.ts`, `src/tests/personalAccount.test.ts`):**
  - Adicionada cobertura para cifragem AES-256-GCM com isolamento cross-tenant via AAD, redação no logger, configuração TLS dos 8 provedores e fluxo HTTP completo de configuração, teste e exclusão LGPD em 1 clique.

## [0.17.0] - 2026-12-06

- **Proteção anti-phishing no envio de Nota Fiscal por e-mail (`src/router/private/NF/nf.schemas.ts`, `src/lib/nodemailer/nodemailer.ts`, `src/router/private/NF/sendEmailNf/sendEmail.usecase.ts`):**
  - Restringido `sendEmailNfSchema` para aceitar apenas `{ nfId, numberNf, destinationEmail }`, removendo `details`, `value` e `clientName` enviados pelo cliente (zero texto livre editável no corpo do e-mail).
  - Padronizado `buildNfEmailContent` com texto-base controlado pela plataforma, formatação BRL (`R$ X.XXX,XX`), data BR (`DD/MM/AAAA`) e CNPJ formatado, além de `Reply-To` para o e-mail da unidade emissora, exibição de telefone e e-mail em texto puro no rodapé, versões HTML e `text` e bloco PIX opcional com Razão Social e CNPJ fixos e aviso anti-fraude.
- **Migration `0023` e preferências de contato/PIX por empresa (`drizzle/0023_company_nf_email_pix.sql`, `src/database/schema/schema.ts`, `src/router/private/companies/`):**
  - Adicionadas as colunas `pix_key_type` (`cnpj`, `email`, `phone`, `evp`), `pix_key` e `pix_bank_name` em `companies` com constraint `companies_pix_key_type_check`, retornadas também em `GET /companies/me`.
  - Estendido `PATCH /companies/me/settings` (`company_admin`) para salvar contato (`email`, `phone`) e PIX da unidade ativa com validação estrita, vinculação forçada ao CNPJ próprio quando `pixKeyType === "cnpj"`, bloqueio de links no nome do banco, bloqueio em contas pessoais (CPF) e auditoria LGPD (`company.settings.updated`).
- **Testes:** Adicionados testes unitários e de integração em `src/tests/security.test.ts` e `src/tests/personalAccount.test.ts`.

## [0.16.0] - 2026-12-05

- **Ampliação da validade do JWT para `1h` e revalidação de tokens expirados (`src/lib/jwt/jwt.ts`, `SECURITY.md`, `personalAccount.test.ts`):**
  - Aumentado `expiresIn` de `"30m"` para `"1h"` (`JWT_EXPIRES_IN_SECONDS = 3600`), mantendo assinatura `HS256`, revogação imediata via `token_version` e checagem ativa de usuário/role no `authMiddleware`.
  - Adicionado teste de integração validando emissão com duração exata de `3600s` e rejeição `401` (`Unauthorized: Invalid or expired token`) para tokens expirados.
- **Correção preventiva em `/clients` para Espaço Pessoal (CPF) e validação opcional (`createClient`, `editClient`, `client.schemas.ts`):**
  - `createClient.usecase.ts` e `editClient.usecase.ts` agora avaliam `effectiveRole` (`request.user.role`, elevada para `company_admin` pelo `authMiddleware` no espaço pessoal do titular), permitindo que usuários com role base restrita criem e editem clientes no próprio espaço CPF sem `403`.
  - Corrigido o `.refine` de `cpf` opcional em `client.schemas.ts` para aceitar string vazia transformada em `undefined` sem erro de validação.

## [0.15.0] - 2026-11-28

- **Monitoramento alarmante de infraestrutura na VPS (`GET /admin/system/metrics`, `src/lib/infraMetrics.ts`, `src/router/private/admin/system/`):**
  - Adicionada telemetria real de RAM do host (`/proc/meminfo`: `hostUsedMb`, `hostTotalMb`, `hostAvailableMb`, `hostPercent`), consumo e limite OOM do container via cgroup v1/v2 (`containerUsedMb`, `containerLimitMb`, `containerPercent`) e uso de `swap` (`swapUsedMb`, `swapTotalMb`, `swapPercent`).
  - Adicionada telemetria de armazenamento (`fs.statfs` em `archives/`): `usedGb`, `totalGb`, `availableGb`, `usedPercent`, tamanho do diretório `archives/` (`archivesMb`) e tamanho do banco PostgreSQL (`pg_database_size` em `databaseMb`).
  - Adicionado array `alerts` com severidade `warning` (`>= 70%` RAM/disco, `>= 55%` swap) e `critical` (`>= 85%` RAM/disco, `>= 80%` swap); alertas `critical` elevam `systemHealth.status` para `"degraded"` e registram warning estruturado no controller.
  - Preservados todos os campos existentes (`status`, `uptimeSeconds`, `databaseConnection`, `memoryUsageMb`, `environment`).
- **Espaço Pessoal (CPF) in-app para usuários CNPJ, contrato HTTP 200 em listas vazias e hardening multi-tenant:**
  - **`POST /companies/personal` (`companies.route.ts`, `companies.controller.ts`, `companies.usecase.ts`):** permite que usuários autenticados de empresas CNPJ (exceto `administrator` SaaS) criem um espaço financeiro pessoal (CPF) isolado, com rate limiting `sensitive` e registro de auditoria LGPD (`company.personal.created`).
  - **Isolamento de contexto pessoal e correção de escalada (`auth.middleware.ts`, `companies.controller.ts`):** `request.user.role` é elevado a `company_admin` exclusivamente dentro do espaço pessoal do próprio CPF, mantendo `GET /companies/me` sempre avaliado pela role base do usuário no banco para impedir enumeração de filiais da matriz empregadora.
  - **Listas vazias com HTTP 200 e `effectiveRole` em serviços (`getServices.usecase.ts`, `getStatus.usecase.ts`, `myServicesList.usecase.ts`, `createServices.usecase.ts`):** tenants recém-criados passam a retornar arrays vazios (HTTP 200) em vez de 404; `myServicesList` filtra `active` e `createServices`/`myServicesList` respeitam a role efetiva no espaço pessoal.
  - **Anonimização LGPD (`account.privacy.ts`):** garante anonimização da conta pessoal associada ao CPF do usuário sem afetar a empresa CNPJ empregadora.
  - **Testes (`personalAccount.test.ts`):** adicionada cobertura completa de criação, isolamento de contexto, não-vazamento de filiais em `/companies/me`, criação/listagem de serviços no espaço pessoal e anonimização segura.

## [0.14.2] - 2026-11-28

- **Sincronização da borda de produção (Nginx) e hardening de PDF:**
  - **Nginx (`infra/nginx-backend-pfm.conf`):** adicionados `server_tokens off;` global e um `default_server` catch-all na porta 80 que descarta (`444`) acessos por IP bruto ou `Host` desconhecido, espelhando o que foi aplicado na VPS (`/etc/nginx/conf.d/pfm-security.conf`, com remoção de `sites-enabled/default`).
  - **Produção sincronizada:** o Nginx da VPS passou a usar as zonas `pfm_api_general`/`pfm_api_sensitive`/`pfm_conn_per_ip`, `X-Forwarded-For $remote_addr` (anti-spoofing), headers de segurança únicos e descarte de `/server-status`.
  - **PDF (`createNf.pdf.ts`):** `getDocument` agora define `enableXfa: false` explicitamente (defesa em profundidade contra conteúdo ativo XFA). Verificado que `pdfjs-dist` 6.5.438 não possui caminho de `eval`/`new Function` (CVE-2024-4367 corrigida desde 4.2.67). Confirmado que a ausência de `@napi-rs/canvas` só afeta renderização gráfica, não a extração de texto usada na validação de NFS-e.
  - **`SECURITY.md`:** registrada a regressão "deriva entre template Nginx do git e a VPS" na consulta obrigatória.

## [0.14.1] - 2026-11-28

- **Hardening pós-revisão de segurança em produção:**
  - **LGPD (`src/lib/lgpd/legal.constants.ts`, `.env.example`):** adicionada `sanitizeLegalControllerDocument` em `getLegalMetadata()` (`GET /public/legal`) para mascarar automaticamente CPFs pessoais de 11 dígitos (`***.XXX.XXX-**`), preservando CNPJs (14 dígitos) e textos descritivos, com testes unitários adicionados em `src/tests/security.test.ts`.
  - **Nginx Edge (`infra/nginx-backend-pfm.conf`):** adicionado `server_tokens off;` também no bloco HTTP (porta 80), removida duplicação de headers de segurança com `@fastify/helmet` via `proxy_hide_header` (`Strict-Transport-Security`, `X-Content-Type-Options`, `X-Frame-Options`, `Referrer-Policy`), incluído `/server-status` na regra de descarte `444` e ajustada sintaxe `listen 443 ssl http2;` compatível com Nginx 1.18+ (Ubuntu 22.04).
  - **Containers & Supply Chain (`Dockerfile`, `compose.yaml`, `compose.production.yaml`):** fixadas tags exatas `oven/bun:1.4.5-alpine` e `postgres:16.15-alpine`, e adicionado `cap_drop: [ALL]` com `cap_add` mínimo (`CHOWN`, `DAC_OVERRIDE`, `FOWNER`, `SETGID`, `SETUID`) ao serviço `postgres`.
  - **Dependências (`bun audit fix`):** verificado que os 3 avisos moderados (`esbuild` em `drizzle-kit`, `glob`/`minimatch` em `@fastify/swagger-ui` e `tap`) afetam apenas `devDependencies` e permanecem bloqueados pelas faixas semver dos pacotes pais (fora do bundle de produção `dist/server.js`).

## [0.14.0] - 2026-11-28

- **Contas Pessoais (CPF, `0021_personal_cpf_accounts.sql`):**
  - Suporte a contas pessoais (`account_type = 'personal'`) com criação atômica e liberação imediata após confirmação OTP no e-mail (`/public/company-requests`), preservando a fila de aprovação do Admin SaaS para contas empresariais (`business` / CNPJ).
  - Validação matemática Módulo-11 de CPF e CNPJ (`src/utils/checkCnpj.ts`, `cpfValidateNormal`) com anti-enumeração em `usecaseRequestCompanyCode` (validação antes das consultas ao banco), mascaramento LGPD de CPF (`maskTenantDocument`) em `/companies/*`, `/account/privacy/*` e `/admin/*`.
  - Isolamento estrito de contas PF: bloqueio `403` em `/nf/*`, `/notes/*`, `/movimentations/*`, `/companies/branches` e `/companies/users`; `isConsolidated` forçado para `false`; categorias financeiras pessoais padrão em `defaultCategories.ts` e lançamentos em `/finance/entries` sem obrigatoriedade de `clientId` (com suporte opcional a `counterpartyName`, mantendo `CLIENT_REQUIRED` para contas PJ).
  - Anonimização LGPD (`POST /account/privacy/anonymize`) estendida para anonimizar tenant pessoal e `company_registration_requests` (`ANON-%`), com incremento de `token_version`.

- **Códigos Automáticos e Preferência Manual (`0022_company_manual_finance_codes.sql`):**
  - Geração automática sequencial de códigos para Centros de Custo (`CC-01`, `CC-02`...) e Categorias Financeiras (por natureza e tipo de conta), com bloqueio `403 MANUAL_CODE_NOT_ENABLED` por padrão.
  - Adicionada preferência administrativa `allow_manual_finance_codes` (`PATCH /companies/me/settings` e atualização pelo Admin SaaS) para habilitar codificação manual em integrações externas.

- **Revisão de Segurança e Hardening — Contas Pessoais (CPF) e Códigos Financeiros Manuais/Automáticos:**
  - **Anti-enumeração (`companyRequests.usecase.ts`):** validação matemática de CPF/CNPJ movida para antes das consultas ao banco em `usecaseRequestCompanyCode`, eliminando divergência `200` vs `400` para e-mails cadastrados; tratamento de colisão concorrente PostgreSQL (`23505`) na auto-aprovação PF; remoção de `.trim()` e alinhamento `8..128` em `adminPassword` (`companyRequests.schemas.ts`) + limpeza de branches duplicados em `companyRequests.controller.ts`.
  - **LGPD & Privacidade (`account.privacy.ts`, `0021_personal_cpf_accounts.sql`, `system.usecase.ts`):** anonimização completa de `company_registration_requests` (com atualização de `company_reg_req_document_length_chk` para aceitar `ANON-%`), incremento de `token_version` ao anonimizar usuário e aplicação de `maskTenantDocument` nas filiais em `usecaseGetCascadeHierarchy`.
  - **Escopo PF e Integridade Financeira (`movimentation.route.ts`, `companies.controller.ts`, `finance.repository.ts`):** bloqueio de `/movimentations` para contas pessoais (`403`), remoção de bloco `403` morto em `GET /companies/branches` (retornando `200 []`), bloqueio de edição de `counterpartyName` após baixa parcial (`409 ENTRY_HAS_SETTLEMENTS`) e proteção contra overflow de banda (`CATEGORY_CODE_BAND_EXHAUSTED`) no gerador automático de categorias.
  - **Governança (`SECURITY.md`, `CLAUDE.md`, `personalAccount.test.ts`):** criada seção obrigatória pré-implementação em `SECURITY.md` documentando todas as regressões recorrentes e novas armadilhas (referenciada em `CLAUDE.md`) e adicionados testes de regressão em `src/tests/personalAccount.test.ts`.

## [0.13.3] - 2026-11-28

- **Versionamento SemVer e Rastreabilidade:**
  - Definida versão unificada `0.13.3` em `package.json` (`src/config/version.ts`), exposta em `/public/health` e no Swagger (`src/app.ts`), alinhada ao histórico completo de marcos (`0.1.0` a `0.13.2` + blindagem P1/P2/P3).

- **Blindagem P1, P2 e P3 pós-testes de estresse (`finance`, `public`, `account`, `lgpd`, `adminData`, `frontend-pfm`):**
  - **P1:** validado escopo intercompany ao mesmo `motherId` em `createEntries`; removida sobrescrita manual de `counterpartyName`/`counterpartyDocument` em `PATCH /finance/entries/:id`, bloqueada troca de `clientId` após baixa parcial e exigido cliente ativo e não anonimizado; protegidos `kind`/`dreGroup`/`parentId` em categorias `isSystem` e adicionada detecção de ciclos em `parentId`; adicionada validação real de calendário UTC em `isoDateSchema` + `diffDaysIso` + faixa de datas no CSV; habilitado `allowNegative` para saldo inicial negativo em `createAccount`.
  - **P2:** erros de aritmética financeira convertidos para `400`; colisão de `Idempotency-Key` entre endpoints e concorrência `23505` tratados como `409` / replay seguro no repositório e com chave estável para retries em `frontend-pfm/src/FinancePanel.tsx`; validada correspondência Serviço ↔ NF ↔ Cliente em `/finance/entries` e `/from-service/:serviceId`; eliminados oráculos de enumeração (`409`/`429`) em `POST /public/company-requests/request-code` e `POST /public/password/forgot`.
  - **P3:** adicionados `Cache-Control: private, no-store` e `rateLimitProfiles.sensitive` em `GET /finance/reports/export` (e `Cache-Control: private, no-store` em `/account/privacy/*`), limpeza automática de `financial_idempotency_keys` (> 30 dias) em `retention.ts` (`deletedExpiredIdempotencyKeys` em `/admin/lgpd/cleanup` e `frontend-pfm/src/services/privacy.ts`), e retorno `400 EMPTY_ADMIN_PAYLOAD` em `/admin/data/:table` sem campos graváveis.
  - Adicionados testes de regressão P1, P2 e P3 em `src/tests/finance.test.ts` e atualizado `SECURITY.md`.

## [0.12.0] - 2026-11-26

- **Módulo Financeiro — Fase 1 (`0020_financial_module_phase1.sql`, `/finance/*`, `MODULO_FINANCEIRO.md`, `MODULO_CONTABILIDADE.md`):**
  - Documentação normativa e arquitetural adicionada em `MODULO_FINANCEIRO.md` e `MODULO_CONTABILIDADE.md`.
  - Migration idempotente `drizzle/0020_financial_module_phase1.sql` criando `financial_accounts`, `financial_categories`, `cost_centers`, `financial_entries`, `financial_settlements` (*append-only*) e `financial_idempotency_keys` com valores em centavos `bigint` e constraints de integridade.
  - Utilitários de aritmética exata (`src/lib/finance/money.ts`), CSV anti-formula injection (`src/lib/finance/csv.ts`), idempotência (`src/lib/finance/idempotency.ts`) e seed padrão PME/SaaS (`src/lib/finance/defaultCategories.ts`, integrado a `src/database/seed.ts`).
  - Novas rotas em `/finance/*` (`accounts`, `categories`, `cost-centers`, `entries`, `entries/from-service/:serviceId`, `entries/:id/settle`, `settlements/:id/reverse`, `reports/cashflow`, `reports/aging`, `reports/export`) com RBAC restrito (`colaborator` bloqueado em 403), locks `SELECT ... FOR UPDATE`, `Idempotency-Key` (liberado também no CORS em `src/policies/cors.ts`) e auditoria LGPD para exportação CSV em `src/app.ts`.
  - Campos bancários/PIX/segredos adicionados ao `redact` do Pino em `src/config/logger.ts`; suíte de testes unitários e de integração adicionada em `src/tests/finance.test.ts`.

- **Correções pontuais pós-revisão de segurança (`logger.ts`, `infra/`, `seed.ts`, `adminLgpd.route.ts`, `SECURITY.md`):**
  - `src/config/logger.ts`: substituída trava booleana por `inFlightFlush` em `createAxiomLoggerStream` (evitando busy-loop em `flush()` durante shutdown) e adicionada validação `resolveSafeAxiomUrl` exigindo `https://` em produção para `AXIOM_URL`, com novos testes em `src/tests/infra.test.ts`.
  - `infra/deploy-off-vm.sh`: substituído IP público real da VM pelo placeholder `ubuntu@seu-servidor.exemplo`.
  - `infra/nginx-backend-pfm.conf`: adicionados `limit_req_zone`/`limit_conn_zone` (com limite mais estrito em `/public/(login|password|company-requests)`) e `proxy_set_header X-Forwarded-For $remote_addr;`.
  - `src/router/private/admin/lgpd/adminLgpd.route.ts`: adicionado `deletedExpiredIncidents` em `cleanupResponseSchema` para manter o retorno completo de `POST /admin/lgpd/cleanup`.
  - `src/database/seed.ts`: `startSeed()` agora verifica se `administrator.system` já existe antes de exigir `ADMIN_DEFAULT_PASSWORD` e `CPFADMIN`, bloqueia senha placeholder em produção e envolve a criação em `db.transaction`.
  - `SECURITY.md`: seção 13 adicionada com padrões OWASP/fiscais para módulos financeiros e contábeis futuros e checklist das correções pontuais atualizado.

## [0.11.0] - 2026-11-25

- **Tooling VPS/Edge, Limpeza e Testes (`infra/`, `package.json`, `compose.production.yaml`, `src/tests/infra.test.ts`):**
  - Removido pacote `@axiomhq/pino` não mais utilizado em `package.json`/`bun.lock`; `BACKEND_IMAGE` parametrizável adicionado em `compose.production.yaml` e `infra` excluído de `.dockerignore`.
  - Adicionados `infra/vps-tune-oci-micro.sh` (swap/ZRAM, `sysctl`, rotação Docker e cron semanal), `infra/nginx-backend-pfm.conf` (proxy reverso com keepalive, streaming de PDF e bloqueio de bots na borda) e `infra/deploy-off-vm.sh` (build local + deploy via SSH sem build na VPS).
  - Adicionada suíte `src/tests/infra.test.ts` cobrindo stream nativo Axiom (batching, cap de 500 eventos, tolerância a falhas) e resolução de `pdf.worker*.mjs`; documentação sincronizada em `SECURITY.md` e `README.md`.

### Infraestrutura, Docker e Performance (Oracle Cloud Micro / 1 GB RAM)

- **Imagem Docker enxuta (`Dockerfile`, `.dockerignore`, `package.json`):**
  - Migrado base para `oven/bun:1-alpine`, build com `--minify`, cache mount do BuildKit e cópia apenas de `dist/server.js` e `dist/pdf.worker.min.mjs` no estágio `production` (sem `node_modules` nem `chown` duplicando camadas).
  - Ampliado `.dockerignore` para excluir metadados de migrations, testes, docs, PDFs/planilhas e arquivos de compose/Docker do contexto de build.
- **Produção Compose e Tuning PostgreSQL (`compose.production.yaml`):**
  - Adicionados limites ajustados para `VM.Standard.E2.1.Micro` (1 GB RAM): `postgres` (`mem_limit: 256m`, `shared_buffers=64MB`, `max_connections=30`, `effective_cache_size=192MB`, `work_mem=2MB`) e `backend` (`mem_limit: 384m`, `read_only: true`, `tmpfs: /tmp`, `stop_grace_period: 15s`, rotação `json-file` 10MBx3).
  - Healthcheck em produção otimizado com `wget` a cada `60s`.
- **Runtime, Logs e PDF (`src/config/logger.ts`, `src/server.ts`, `src/database/index.ts`, `createNf.pdf.ts`, `getNfFile.controller.ts`):**
  - Substituído worker thread `@axiomhq/pino` por stream Pino nativo com buffer limitado (500 eventos, flush em lote via `fetch`) e `flushLogger()`.
  - Adicionado graceful shutdown (`SIGTERM`/`SIGINT`) encerrando Fastify, pool PostgreSQL (`closeDatabase`) e logs; pool configurável via `DB_POOL_MAX` (padrão `8`, `idle_timeout: 20`, `max_lifetime: 1800`).
  - `validateNfPdf` resolve `dist/pdf.worker.min.mjs` com fallback para `node_modules` e define `disableFontFace: true`; `getNfFileController` usa streaming (`createReadStream`) em vez de carregar PDFs inteiros em memória.
  - Novas variáveis opcionais documentadas em `.env.example`: `DB_POOL_MAX` e `AXIOM_URL`.

### Segurança e Hardening (OWASP — Rodadas P0 e P1)

- **Multi-tenancy e Autorização:**
  - `companies`: corrigido escopo de `company_admin` de filial para impedir gestão da Matriz ou filiais irmãs e troca de usuários entre empresas sem limpeza do vínculo anterior em `user_companies`.
  - `auth.middleware.ts`: validação de UUID em `x-company-id`, aplicação server-side da trava `passwordChangeRequired`, e bloqueio *fail-closed* (`403`) para usuários sem empresa ativa fora de rotas de conta/admin SaaS.
  - Repositórios (`clients`, `services`, `bundled`, `nf`, `movimentation`) e usecases: comportamento *fail-closed* quando `companyIds` está vazio/ausente, filtro `bundled.active = true` para `colaborator`, e validação de chaves estrangeiras (`movimentationId`, `nfId`, `destinationClientId`, `destinationUserId`) no escopo do tenant.
  - `clients`: removido acesso de escrita para `colaborator` e restringido `GET /clients` de `colaborator` apenas aos clientes de seus serviços em `bundled` ativos (com CPF mascarado).
  - `types`: mutações (`POST /types`, `PATCH /types/:id/deactivate`) restritas ao papel `administrator` com regex de allowlist no nome.
- **Arquivos, PDFs, E-mail, JWT e OTP:**
  - `NF` e `src/lib/archivePath.ts`: `POST /nf/sendemail` agora usa dados e `pathFile` autoritativos do banco dentro de `archives/` (bloqueando Path Traversal e exfiltração cross-tenant), com partição de novos uploads por `companyId`, verificação de `fs.realpath`, limites no `@fastify/multipart` (`10 MB`, `1` arquivo), validação de magic bytes `%PDF-`, limite de 20 páginas e timeout no `pdfjs-dist`.
  - `nodemailer.ts`: escape HTML em todos os templates, sanitização contra Header Injection, `requireTLS` para STARTTLS e propagação de erro em `sendEmailNf` sem vazar metadados SMTP na resposta HTTP.
  - `app.ts` e `jwt.ts`: validação fail-fast de `JWT_SECRET` em produção, algoritmo `HS256` fixado, error handler global sanitizado, limites HTTP/timeouts e auditoria corrigida para `GET /notes/:id/file`, `/admin/lgpd/*` e `/admin/company-requests`.
  - `adminData`: allowlist estrita de colunas graváveis por tabela e máscara de CPF na saída.
  - `emailVerificationCodes`: verificação e consumo atômicos em transação e cooldown de 60s entre envios (`429`).
- **Infraestrutura e Documentação:**
  - Criado `SECURITY.md` com padrões OWASP aplicáveis à stack e referência obrigatória em `CLAUDE.md` e `README.md`.
  - `Dockerfile` de produção passou a executar com usuário não-root `USER bun`; `compose.production.yaml` recebeu `no-new-privileges`, `cap_drop: ALL`, `mem_limit` e `pids_limit`; `.dockerignore` e `.gitignore` ampliados.
- **Revogação de JWT, Anti-Enumeração, Pool/Logs e Testes (Rodada 3):**
  - Adicionada coluna `token_version` (`drizzle/0019_user_token_version.sql`) com claim `tv` validada no `authMiddleware` e incrementada em toda troca/reset de senha (`PATCH /account/password` passa a retornar novo `token`).
  - Login com proteção contra timing oracle, checagem de `role.active` e limite de senha de `6..128` sem `.trim()`; `companies` com senha `8..128`; validação de OTP antes de checagens de conflito no onboarding público; correção do cálculo/limpeza em `checkCpf.ts`.
  - Transação atômica na aprovação/rejeição de solicitações de empresa, update único em `editService`, remoção de `id` opcional em `serviceCreateBaseSchema` e rate limit `sensitive` em `/account/password`, `/account/privacy/export` e `/account/privacy/anonymize`.
  - Removidos pacotes não usados/dev de `dependencies` em `package.json` (`@fastify/swagger*` carregado dinamicamente em dev), adicionados `connect_timeout`/`statement_timeout` no pool PostgreSQL, bloqueio de `demoSeed` em produção, redação Pino com wildcards, CORS/Helmet reforçados, expurgo de `security_incidents` (5 anos) em `retention.ts` e suíte `src/tests/security.test.ts` (`bun test`).

## [0.5.0] - 2026-11-01

### Produção e observabilidade

- Adicionado estágio de imagem Docker para produção.
- Adicionado `compose.production.yaml` com restart, healthcheck, banco privado e
  execução do build compilado.
- Adicionado suporte a `AXIOM_TOKEN`, `AXIOM_DATASET`, `LOG_LEVEL` e
  `AUDIT_LOG_ENABLED`.
- Adicionado log estruturado de auditoria para POST, PUT, PATCH e DELETE.
- Mantida a remoção de dados sensíveis dos logs.
- Adicionada troca obrigatória da senha inicial do administrador.
- Adicionada a rota autenticada `PATCH /account/password`.
- Login passou a retornar `passwordChangeRequired`.
- Adicionada a migration `0012_password_change_required.sql`.
- Credenciais do PostgreSQL passaram a ser obrigatórias via ambiente.

### Seed

- O seed passou a criar somente roles, administrador, status de serviço e tipos
  de NF essenciais.
- Removido o carregamento automático de dados demonstrativos.

### Administração

- Unificadas as operações administrativas em `/admin/data/:table`.
- Adicionados GET paginado, GET por ID, POST e PATCH para as tabelas permitidas.
- Acesso restrito exclusivamente ao papel `administrator`.

### NF, serviços e movimentações

- `movimentationId` tornou-se opcional na criação de NF.
- Adicionado filtro de serviços por `clientId`.
- Adicionadas rotas de tipos e movimentações com permissões específicas.

### Correções

- Corrigido o healthcheck do PostgreSQL para usar `POSTGRES_USER` e
  `POSTGRES_DB` configurados no ambiente, inclusive em produção.

## Histórico de Marcos (`0.1.0` – `0.13.2`)

| Versão | Marco |
| --- | --- |
| `0.1.0` | Base da API (`Bun`, `Fastify`, `Drizzle`, `Zod`, `JWT`, `Helmet`, `Rate Limit`, `Users/Roles`, `Seed`, `Axiom`) |
| `0.2.0` | Domínio de Clientes, Serviços, Status, vínculo `bundled` (colaborador) e Dashboard Home |
| `0.3.0` | Menu de Serviços/Clientes, edição, paginação global e injeção de dependências |
| `0.4.0` | Notas Fiscais (criação, anexo, desativação lógica), Tipos e Movimentações |
| `0.5.0` | Primeiro lançamento em produção integrado ao frontend (`01/11/2026`) |
| `0.6.0` | Validação de PDF de NF com `pdfjs-dist`, preview, reanexo e reativação |
| `0.7.0` | Envio de Notas Fiscais por e-mail com anexo PDF (`Nodemailer`) |
| `0.8.0` | Evolução BI no frontend (filtros cruzados, drill-down e Master-Detail) |
| `0.9.0` | Multi-Tenant hierárquico (Matriz/Filiais), onboarding OTP e recuperação de senha |
| `0.10.0` | Conformidade LGPD completa (ANPD Res. 15/18/19, auditoria, DPO) e rebranding para PFM |
| `0.11.0` | Hardening OWASP (`token_version`, guards tenant/PDF, CSP, container não-root) |
| `0.12.0` | Módulo Financeiro — Fase 1 (`0020_financial_module_phase1.sql`) e infra VPS 1 GB |
| `0.13.0` – `0.13.2` | Apresentação Pública & Demonstrativo Interativo (`frontend-pfm`) |

## Como registrar uma nova alteração

Inclua uma entrada na data correspondente contendo:

- área afetada;
- rota ou tabela;
- comportamento anterior e novo;
- permissões;
- impacto para frontend e produção;
- migration ou variável de ambiente necessária.
