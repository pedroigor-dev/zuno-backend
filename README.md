# Zuno Studio · API

Backend do [Zuno](https://github.com/pedroigor-dev/zuno): salas colaborativas com quadro, código, decisões, tarefas Kanban e conversa. **NestJS + TypeScript + Socket.IO + PostgreSQL**, em um repositório independente do frontend.

## Comunidades compartilhadas

`/communities` exige sessão autenticada. Comunidades privadas têm participação por convite (7 dias/100 usos), canais de texto, histórico paginado, respostas, reações e edição/exclusão pelo autor. O criador gerencia canais e convites. Cada comunidade aponta para uma bancada persistente do Studio. Limites iniciais: 20 comunidades criadas por conta, 50 participações, 100 membros e 50 canais por comunidade; mensagens de até 4.000 caracteres.

O namespace Socket.IO `/communities` notifica somente as contas participantes; o cliente relê os dados pela API autorizada. Tabelas normalizadas e índices são criados de forma aditiva no SQLite/PostgreSQL. Fotos permanecem no armazenamento de mídia, fora das tabelas de mensagens. Notificação em memória pressupõe uma instância da API; múltiplas réplicas precisam de pubsub/adapter e revisão dos bloqueios transacionais.

`test/communities.test.cjs` verifica duas contas, um terceiro sem acesso, identidade do autor, idempotência, eventos, paginação e persistência após reinício. Não há migração automática das conversas locais do navegador para comunidades compartilhadas.

## Começar com Docker

Copie `.env.example` para `.env` e adicione `RUNNER_SECRET` com pelo menos 32 caracteres aleatórios. Não versione esse segredo. Veja os limites e a preparação do [executor](runner/README.md).

```sh
docker pull node:24-alpine
docker pull python:3.13-alpine
docker compose up -d --build
docker compose ps
```

- API: `http://localhost:3002`; health check: `GET /health`.
- PostgreSQL: `localhost:5433`, banco/usuário `zuno`, senha local de desenvolvimento `zuno_local`.
- As portas são publicadas apenas em `127.0.0.1`.
- O volume `zuno-postgres` preserva as salas após reinício dos containers.
- O container da API usa Node.js 24 e executa como usuário não root.

O Compose é uma configuração **local**, não de produção. As credenciais de demonstração devem ser substituídas em qualquer hospedagem. Não use `docker compose down -v` se quiser preservar os dados.

Execute o frontend no repositório irmão `../zuno`, com `npm ci` e `npm run dev`. Abra `http://localhost:3001/`, clique em Zuno Studio e use “Entrar no ambiente local”. A bancada abre dentro da comunidade. `/studio` continua disponível como catálogo de desafios.

## Desenvolvimento com Node

Requisito: Node.js 24. Caso a API já esteja no Docker, pare apenas seu container para liberar a porta:

```sh
docker compose stop api
docker compose up -d postgres
npm ci
```

Copie `.env.example` para `.env`. `npm start` carrega esse arquivo automaticamente:

```sh
npm run build
npm start
```

| Variável       | Uso                                                     |
| -------------- | ------------------------------------------------------- |
| `API_PORT`     | Porta HTTP/WebSocket; padrão 3002                       |
| `API_HOST`     | Padrão 127.0.0.1; no container, 0.0.0.0                 |
| `WEB_ORIGINS`  | Origens exatas permitidas, separadas por vírgula        |
| `DATABASE_URL` | Conexão PostgreSQL; use a URL local do exemplo com Node |
| `SQLITE_PATH`  | Caminho opcional do fallback SQLite                     |

Sem `DATABASE_URL`, a API usa SQLite em `data/studio.sqlite`. Esse fallback permite desenvolvimento sem Docker. O caminho dos dados e `.env` estão fora do Git. A API espera a inicialização do banco antes de começar a atender.

## Contratos e fluxo

```mermaid
sequenceDiagram
    participant A as Navegador A
    participant API as NestJS
    participant DB as PostgreSQL
    participant B as Navegador B
    A->>API: POST /rooms (título, desafio)
    API->>DB: Sala inicial e hash do convite
    API-->>A: Sala e token de convite
    B->>API: Socket.IO auth (sala, token, nome)
    API-->>B: room.snapshot + room.presence
    A->>API: room.operation (id, tipo, versão de origem)
    API->>DB: UPDATE condicionado à revisão atual
    DB-->>API: Atualização confirmada
    API-->>A: Confirmação e snapshot
    API-->>B: room.snapshot
```

`POST /rooms` recebe `{ title, challengeId }` e retorna `{ room, token }`. Todas as rotas de salas exigem cookie de sessão. `GET /rooms/:id` também exige `Authorization: Bearer <token>`. Requisições de escrita exigem Origin permitido. O token aleatório de 256 bits é retornado na criação; apenas seu hash SHA-256 é armazenado no banco.

O handshake Socket.IO recebe `{ roomId, token, name }` em `auth`, além do cookie de sessão e Origin permitido. Eventos do servidor: `room.snapshot`, `room.presence`. Alterações usam `room.operation` com confirmação `{ ok, room?, error?, conflict? }`.

| Operação                     | Controle                                                          |
| ---------------------------- | ----------------------------------------------------------------- |
| `board.put` / `board.delete` | Versão por elemento; novos elementos usam `baseVersion: -1`       |
| `drawing.merge`              | Cena Excalidraw; versão/nonce por elemento, exclusões preservadas |
| `code.save`                  | Versão do código compartilhado                                    |
| `notes.save`                 | Versão das decisões                                               |
| `chat.send`                  | ID da operação evita repetição dentro da janela recente           |
| `goal.set`                   | Último valor confirmado para aquele item                          |

O esquema Zod completo está em `src/contracts/studio.ts`. O frontend mantém uma cópia versionada e inclui scripts de sincronização entre os dois checkouts.

## Concorrência e persistência

Cada sala é um documento JSONB com uma revisão crescente. O `RoomStore` faz atualização atômica condicionada à revisão (`compare-and-swap`). Escritas independentes são reaplicadas ao estado mais recente; código, decisões e elementos obsoletos retornam conflito em vez de sobrescrever silenciosamente.

A janela de deduplicação guarda os últimos 200 IDs confirmados. Não é uma garantia ilimitada de processamento exatamente uma vez. Cada operação altera o estado e o histórico de IDs na mesma atualização do documento.

```text
src/main.ts                  Bootstrap, módulo e health check
src/contracts/studio.ts     Schemas, mensagens e desafios
src/rooms/room-controller.ts HTTP e limite de criação
src/rooms/room-gateway.ts   Conexão, autorização, presença e eventos
src/rooms/room-service.ts   Validação, conflitos e aplicação de operações
src/rooms/room-store.ts     Persistência PostgreSQL / SQLite e escrita atômica
test/rooms.test.cjs         Integração HTTP, Socket.IO e banco real
```

## Testes

```sh
npm ci
npm test
```

Por padrão, os testes usam um SQLite temporário. Para PostgreSQL, crie **um banco exclusivo de testes**:

```sh
docker compose exec postgres createdb -U zuno zuno_test
```

No PowerShell:

```powershell
$env:TEST_DATABASE_URL='postgresql://zuno:zuno_local@localhost:5433/zuno_test'
npm test
Remove-Item Env:TEST_DATABASE_URL
```

Os testes ignoram a `DATABASE_URL` da aplicação e só usam PostgreSQL com `TEST_DATABASE_URL` explícita. Cobrem entradas inválidas, token incorreto, sincronização entre clientes reais, replay de operação, versões concorrentes, limites de código, isolamento de salas e persistência após reinício. A CI em `.github/workflows/ci.yml` verifica formatação, executa a mesma suíte em SQLite e PostgreSQL e constrói a imagem Docker a cada push ou pull request. Acompanhe as execuções em [GitHub Actions](https://github.com/pedroigor-dev/zuno-backend/actions).

## Escopo e limites

- O acesso exige conta autenticada e convite. GitHub OAuth com PKCE, sessões HttpOnly revogáveis e cotas persistentes estão implementados. O convite ainda não tem expiração, rotação ou papéis; trate-o como uma chave compartilhada.
- WebSocket é restrito às origens configuradas, com validação de mensagens e limite de 40 operações por segundo por conexão. Criação de salas tem limite por IP, em memória.
- Quadro Excalidraw: 500 elementos incluindo exclusões, 3.000 pontos por traço e 2 MB por cena. Imagens locais PNG/JPEG/WebP; SVG e conteúdo web incorporado não são aceitos. Há 200 mensagens recentes, código de 40 mil caracteres e decisões de 6 mil caracteres por sala.
- O backend foi projetado para **uma instância**. O broadcast e a presença não são distribuídos; escalabilidade horizontal da colaboração requer adaptador e testes próprios. Sessões, cotas e reservas de execução já são compartilhadas pelo PostgreSQL.
- `POST /rooms/:id/executions` executa o rascunho em um container descartável pelo serviço privado `runner`. Exige sessão, Origin autorizado, token da sala e disponibilidade nas cotas. A API nunca executa código no próprio processo. Leia o [modelo de isolamento e seus limites](runner/README.md) antes de qualquer exposição pública.
- O documento inteiro é transmitido a cada alteração. Antes de salas grandes, medir tráfego e introduzir deltas, compactação e testes de carga.
- O health check confirma o processo após inicialização; não substitui monitoramento contínuo de saúde do banco.

Esta é uma entrega funcional para desenvolvimento e validação do produto, sem alegação de prontidão para produção pública.

## Autenticação, cotas e publicação

A API oferece `GET /auth/me`, `GET /auth/github`, callback GitHub e `POST /auth/logout`. O endpoint `/auth/development` usa uma identidade local fixa e só existe quando explicitamente habilitado fora do modo público. O Compose local habilita esse fluxo; não use essa configuração na internet.

Contas têm 10 execuções/minuto, 50/dia UTC e 10 criações de sala/dia. Reservas atômicas limitam a uma execução por pessoa/sala e duas globais, com teto global de 1.000 tentativas/dia. Reiniciar não apaga o consumo. Testes cobrem PKCE/state, revogação/expiração, CSRF, concorrência e recuperação após reinício.

`task.put` / `task.delete` usam versão por cartão e migram o checklist existente. São até 80 cartões, com título, descrição e status; tarefas do desafio não podem ser excluídas.

Os [templates e o roteiro de publicação](deploy/README.md) separam API e executor. O modo público exige HTTPS, PostgreSQL, GitHub OAuth e, para executar código, worker dedicado com gVisor e imagens por digest. Nenhum servidor externo foi provisionado por esses arquivos.

Para testes temporários com amigos em outras redes, veja o [guia de HTTPS + TURN gratuito](deploy/PREVIEW.md).
