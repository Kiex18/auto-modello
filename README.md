# Auto Modello

Auto Modello sceglie il modello e il livello di ragionamento per ogni richiesta. La mod originale per Claude Code e la versione per Codex condividono il predittore in [hooks/learn.ts](hooks/learn.ts). Il profilo si costruisce sul computer di chi usa la mod.

| Ambiente | Cosa cambia |
| --- | --- |
| Claude Code con la mod caricata | Modello e impegno a ogni turno della chat principale |
| Codex avviato con `codex-auto` | Modello e impegno a ogni invio, anche quando si riprende la chat |
| App Codex con hook opzionale | Mostra un suggerimento. Il selettore dell’app mantiene il controllo del modello attivo. |

## Codex

Servono macOS o Linux, Node.js 24 o successivo e Codex CLI già collegato. Avvia Codex almeno una volta per caricare il catalogo dei modelli. Dalla radice del progetto esegui

```sh
node codex/install.mjs
codex-auto modello
codex-auto --dry-run "Correggi il bug nel file"
codex-auto
```

L’installer copia il codice in `~/.local/share/auto-modello` e crea `~/.local/bin/codex-auto`. Se la cartella non è nel PATH, usa il percorso completo. Non servono pacchetti npm. Dopo un aggiornamento ripeti l’installazione.

Scrivi una richiesta per riga. Ogni invio in chat esegue un turno reale di Codex e può consumare quota. Il comando usa `codex exec` e `codex exec resume`, quindi le richieste di autorizzazione interattive possono essere respinte. Usa una cartella di progetto. Per lavorare fuori da Git puoi scegliere esplicitamente `--outside-git`. Il programma non cambia il sandbox o il modello predefinito.

| Comando | Risultato |
| --- | --- |
| `codex-auto --dry-run "richiesta"` | Anteprima locale senza chiamata al modello |
| `codex-auto --resume UUID` | Riprende la chat identificata dal codice stampato dal programma |
| `codex-auto impara` | Ricostruisce il profilo dalle sole sessioni Codex |
| `codex-auto impara --claude` | Include anche la cronologia Claude nei successivi aggiornamenti locali |
| `codex-auto simula` | Confronta i costi sui turni conclusi con contatori disponibili |
| `/modello`, `/modello impara` | Mostra o aggiorna il profilo nella chat del programma |
| `/modello complesso`, `/modello gpt-6.2-sol high` | Fissa una scelta per la chat corrente |
| `/modello auto`, `/exit` | Riattiva il routing oppure chiude il programma |

### Qualità e risparmio

Per i lavori aperti, come implementazione, grafica e debug, la modalità automatica usa Astra xhigh. Il livello di difficoltà stimato dalla cronologia è un segnale di lavoro, non una prova che un modello meno costoso dia lo stesso risultato. Le combinazioni manuali prevalgono sulla selezione automatica.

Il programma può usare un modello più economico quando un controllo locale copre l’intera risposta. Sono supportati somma, differenza e prodotto di due interi, ordinamento di liste numeriche e formattazione JSON. Esempi di richieste riconosciute

- `Quanto fa 881 * 23? Rispondi solo col numero.`
- `Ordina in ordine crescente: 12, 4, 12, -6`
- `Formatta questo JSON con indentazione di 2 spazi: {"a":1,"b":true}`

Il programma controlla il risultato prima di stamparlo. Se non passa e il turno non ha usato strumenti, riprova una sola volta con Astra xhigh. Se anche il secondo risultato fallisce, segnala l’errore. La verifica riguarda il testo restituito. Entrambi i tentativi possono consumare crediti e restare nella cronologia. Per lavori critici controlla sempre il risultato.

Per le ricerche circoscritte sul codice, `node codex/install.mjs --explorer` installa un agente personale `explorer` su GPT-6 Luna high. Vale anche per le nuove sessioni nell’app. Entra in gioco quando Codex delega a quel ruolo. Le istruzioni limitano il lavoro alla raccolta di riferimenti verificabili. I permessi restano quelli della sessione. L’agente principale conserva la responsabilità delle modifiche, delle decisioni e dei test. L’installer conserva un eventuale `explorer.toml` esistente.

Per confrontare i modelli puoi eseguire `node codex/benchmark.mjs`. **Questa prova consuma quota** per tre turni su un progetto temporaneo con cinque file sintetici. Verifica gli stessi sei risultati attesi per ciascun modello e mostra i token rilevati e i crediti stimati. Una prova superata dimostra la correttezza su quel caso. Non misura la qualità generale di un modello.

### Suggerimenti nell’app

Esegui `node codex/install.mjs --desktop` per aggiungere un hook informativo. L’installer conserva un backup di `hooks.json`. Nella CLI apri `/hooks`, scegli `UserPromptSubmit`, verifica e abilita solo la voce `codex-auto --hook`. Avvia una nuova sessione. L’avviso distingue il modello suggerito da quello attivo. Gli [hook di Codex](https://learn.chatgpt.com/docs/hooks) non offrono un cambio del modello del turno.

Per disinstallare anche il profilo Explorer invariato esegui `node codex/install.mjs --remove`. Il profilo resta in `~/.local/state/auto-modello/profile.json`. Per cancellare anche le statistiche elimina quel file.

## Claude Code

Dalla radice del progetto puoi provare la mod in una sessione con

```sh
claude plugin validate .
claude plugin test .
claude --plugin-dir "$PWD"
```

Serve una versione di Claude Code con supporto ai moduli TypeScript per gli hook. Usa `/modello` per vedere il profilo e le scelte, `/modello impara` per rifare lo studio, `/modello sonnet high` per fissare una combinazione o `/modello auto` per tornare alla scelta automatica. Fable è riservato alla selezione manuale. La versione Claude può richiedere la compattazione della chat quando cambia modello con almeno il 40% della finestra occupata. I subagenti mantengono le proprie impostazioni.

## Apprendimento e privacy

- Il profilo usa fino a 2.000 esempi, soglie al 40° e 80° percentile e fino a sette richieste simili confrontate con TF-IDF e similarità del coseno. Servono almeno tre vicini. Una correzione riconosciuta può alzare il livello dell’esempio precedente.
- La difficoltà stimata deriva da chiamate, token di output e modifiche osservate. Dove mancano i contatori Codex, lo studio stima il lavoro dai messaggi. Le trascrizioni locali possono cambiare formato. Gli aggiornamenti leggono i file cambiati al successivo avvio o turno.
- Codex salva statistiche e impronte delle parole con la chiave locale, senza salvare i prompt nel profilo. Le impronte possono essere confrontate con un dizionario da chi possiede il file. Tratta il profilo come dato privato. Il classificatore di Codex gira in locale. Il prompt corrente viene inviato normalmente quando esegui un turno reale.
- Claude legge la propria cronologia in locale e conserva le parole degli esempi nello spazio dati della mod. Quando il profilo non basta, può inviare ad Haiku fino a 4.000 caratteri della richiesta corrente per classificarla.
- Non pubblicare cronologie, profili, configurazioni personali o file delle credenziali.

## Come leggere la simulazione

Il confronto prende Astra xhigh come riferimento e usa le [tariffe Standard in crediti](https://learn.chatgpt.com/docs/pricing) per input, letture della cache e output. Per ogni chat Codex la simulazione esclude dal profilo gli esempi di quella chat e ricalcola le soglie. Considera solo i turni principali conclusi con messaggio utente e contatori per richiesta. A ogni cambio di modello tratta la prima lettura del contesto come fredda. Poi riusa i conteggi osservati. Non esegue le richieste, non prevede i tentativi aggiuntivi e non include il lavoro degli agenti delegati.

Il numero di chiamate e token resta fisso nel confronto. Nella pratica possono cambiare anche la qualità, i tentativi e il ragionamento. I crediti stimati non misurano il risparmio di token, le ore di abbonamento o una fattura API. Le soglie di qualità e la durata della cache sono euristiche. I prezzi nel codice vanno aggiornati se cambiano le tariffe.

## Test

```sh
node --test codex/test.mjs
claude plugin test .
```

I test Codex usano dati sintetici e una home temporanea. Per il controllo TypeScript del plugin, il file `tsconfig.json` richiede i tipi generati dall’ambiente di sviluppo Claude Code in `.claude-plugin/types`. Questi file non sono necessari al programma Codex.
