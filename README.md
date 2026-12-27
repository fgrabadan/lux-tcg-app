# Lux TCG · App

App interno da Lux TCG: caixa, vendas, estoque com fotos, pedidos, clientes, calendário do Instagram e disparos da comunidade do WhatsApp.

- Site estático (HTML + JS), sem build.
- Dados e fotos no Supabase (projeto `luxtcg-app`), acesso só para e-mails liberados na tabela `membros`.
- Publicado no Cloudflare Pages a partir deste repositório: cada push na `main` atualiza o app.

## Arquivos
- `index.html`: o app.
- `lux-supabase.js`: login e ligação com o Supabase.
- `vendor/supabase.js`: biblioteca do Supabase (v2.120.0).
- `cards/`: imagens das cartas usadas no app.
- `manifest.webmanifest` e ícones: instalação na tela inicial do iPhone.

A chave que aparece em `lux-supabase.js` é a chave pública (publishable) do Supabase. Ela pode ficar no código, porque o acesso aos dados é bloqueado pelas regras do banco para quem não está em `membros`. Nunca coloque aqui a chave secreta (service_role).
