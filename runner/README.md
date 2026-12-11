# Executor local do Zuno

O endpoint da API exige a chave da sala. A API chama este serviço por uma rede Docker, usando um segredo separado. Não há porta publicada do executor. Somente este componente confiável monta o socket Docker; a API e os programas executados não recebem esse socket.

Cada execução usa um container descartável: usuário 65534, rede desativada, raiz somente leitura, capabilities removidas, no-new-privileges e seccomp padrão do Docker. Limites: 192 MiB, 0,5 CPU, 32 processos, 16 MiB de área temporária, 7 segundos incluindo inicialização, 64 KiB de saída. Duas execuções globais, uma por sala e intervalo mínimo de 3 segundos. Não há instalação de pacotes, acesso à internet ou montagem de arquivos do host.

JavaScript usa módulos ES; TypeScript usa remoção nativa de tipos do Node 24 (não é typecheck e não suporta todas as transformações do tsc). Python 3.13 usa modo isolado. stdin é fornecido antes da execução, não é um terminal interativo.

## Preparar

Adicione RUNNER_SECRET com pelo menos 32 caracteres aleatórios ao arquivo .env ignorado pelo Git. Use o mesmo segredo para API e executor; nunca o frontend.

```sh
docker pull node:24-alpine
docker pull python:3.13-alpine
docker compose up --build -d
```

O executor usa `--pull=never`: imagens ausentes causam falha, sem downloads durante requisições. Atualize as imagens conscientemente. Execute `TEST_SANDBOX=1 node --test test/sandbox.integration.cjs` (no PowerShell: `$env:TEST_SANDBOX='1'`).

## Limite de segurança

Docker compartilha o kernel e não é uma garantia absoluta contra código hostil. O socket dá ao serviço executor poder sobre o daemon. Esta configuração é para uso local controlado, com API vinculada a 127.0.0.1. Antes de abrir um serviço público: hospede o executor em máquina dedicada sem dados sensíveis, use isolamento adicional como gVisor ou microVM, autenticação por usuário, quotas persistentes, imagens por digest, auditoria e proteção contra abuso. Não exponha o socket ou o endpoint interno.

Referências: [Docker run](https://docs.docker.com/engine/containers/run/), [seccomp](https://docs.docker.com/engine/security/seccomp/).

## Modo público

A implementação agora inclui autenticação e cotas persistentes na API. O worker em `ZUNO_DEPLOYMENT=public` recusa iniciar sem `SANDBOX_RUNTIME=runsc` e imagens por digest, sem fallback. Use o [roteiro e os templates de hosts separados](../deploy/README.md); a configuração local acima não habilita um serviço público.
