document.addEventListener("DOMContentLoaded", () => {
    // 1. AWS Architecture Interactive Data (Citibank Workflows)
    const ARCHITECTURES = {
        settlement: {
            badge: "STEP FUNCTIONS · STANDARD WORKFLOW",
            title: "Multi-Stage Payment Settlement Pipeline",
            highlights: [
                {
                    label: "Why Standard Workflow",
                    text: "Exactly-once step execution, 1-year max runtime, and visual audit trail for banking compliance."
                },
                {
                    label: "Async Bank Rail Integration",
                    text: ".waitForTaskToken pauses execution cleanly until clearing-rail ACK returns via SQS/Lambda."
                }
            ],
            nodes: [
                {
                    step: "01",
                    name: "Payment Ingress & Auth",
                    sub: "REST / Event entry with JWT validation",
                    service: "API Gateway / Kafka",
                    connector: "Invokes StartExecution with idempotency key",
                    description: "Receives payment instruction requests via Amazon API Gateway (Cognito/JWT Lambda Authorizer) or Kafka payment topics, generating a deterministic idempotency key before initiating orchestration.",
                    trigger: "HTTPS POST via API Gateway or Kafka consumer bridge",
                    resilience: "Idempotency check in Redis/DynamoDB prevents duplicate debit workflows on client retries.",
                    codeLabel: "Java 17 · StartExecution Request",
                    code: `StartExecutionRequest req = StartExecutionRequest.builder()
    .stateMachineArn(settlementArn)
    .name("txn-" + payment.idempotencyKey())
    .input(objectMapper.writeValueAsString(payment))
    .build();
sfnClient.startExecution(req);`
                },
                {
                    step: "02",
                    name: "Validation & Ledger Posting",
                    sub: "Java 17 Lambda (SnapStart enabled)",
                    service: "AWS Lambda",
                    connector: "Choice state routes High-Value vs Standard rails",
                    description: "Validates account balances, KYC/sanctions flags, and posts initial pending ledger entries using Spring Cloud Function and AWS SDK v2.",
                    trigger: "Step Functions Task state invocation",
                    resilience: "Exponential Retry on transient DB/network errors; Catch block routes unrecoverable failures to Compensation state.",
                    codeLabel: "ASL · Retry & Catch Block",
                    code: `"Retry": [{
  "ErrorEquals": ["States.TaskFailed", "TransientDbException"],
  "IntervalSeconds": 2,
  "MaxAttempts": 3,
  "BackoffRate": 2.0
}],
"Catch": [{
  "ErrorEquals": ["States.ALL"],
  "Next": "CompensateLedgerState"
}]`
                },
                {
                    step: "03",
                    name: "Clearing-Rail Async Callback",
                    sub: "Step Functions .waitForTaskToken",
                    service: "Step Functions",
                    connector: "Pauses at zero compute cost until rail ACK arrives",
                    description: "Dispatches settlement payload to the external clearing rail via SQS and suspends the Step Functions execution until the clearing confirmation handler calls SendTaskSuccess.",
                    trigger: "SQS callback worker receives clearing-rail ACK/NACK",
                    resilience: "HeartbeatSeconds + TimeoutSeconds automatically trigger fallback reconciliation if rail ACK stalls.",
                    codeLabel: "ASL · Callback Task Pattern",
                    code: `"Resource": "arn:aws:states:::sqs:sendMessage.waitForTaskToken",
"Parameters": {
  "QueueUrl": "\${ClearingOutboundQueueUrl}",
  "MessageBody": {
    "payload.$": "$",
    "taskToken.$": "$$.Task.Token"
  }
},
"TimeoutSeconds": 900`
                },
                {
                    step: "04",
                    name: "Final Settlement & Audit Stream",
                    sub: "Commit ledger + compliance log",
                    service: "DynamoDB Streams",
                    connector: "Streams immutable audit events to CloudWatch & Kafka",
                    description: "Finalizes settlement status, emits structured JSON audit logs to CloudWatch, and streams state transitions via DynamoDB Streams to Kafka compliance topics.",
                    trigger: "DynamoDB Streams CDC (NEW_AND_OLD_IMAGES)",
                    resilience: "100% end-to-end regulatory audit traceability across quarterly compliance reviews.",
                    codeLabel: "Callback Handler · Java",
                    code: `sfnClient.sendTaskSuccess(
    SendTaskSuccessRequest.builder()
        .taskToken(ack.taskToken())
        .output(serializedSettlementResult)
        .build()
);`
                }
            ]
        },
        alerts: {
            badge: "EVENT-DRIVEN FAN-OUT · PARTIAL BATCH",
            title: "Real-Time Transaction & Compliance Alerting",
            highlights: [
                {
                    label: "Partial Batch Isolation",
                    text: "ReportBatchItemFailures ensures 1 poison message never forces re-delivery of 9 healthy alerts."
                },
                {
                    label: "Cost Optimization",
                    text: "Decoupled notification bottlenecks from core JVM services, reducing serverless compute costs by 22%."
                }
            ],
            nodes: [
                {
                    step: "01",
                    name: "Domain Event Filtering",
                    sub: "Content-based event routing rules",
                    service: "Amazon EventBridge",
                    connector: "Matches high-value / fraud / compliance rules",
                    description: "Core banking microservices emit structured domain events to a custom EventBridge bus, routing only qualifying alert events by transaction type, threshold, and severity.",
                    trigger: "PutEvents from core banking services",
                    resilience: "Schema registry enforcement + dead-letter archive on unmatched or failed target deliveries.",
                    codeLabel: "EventBridge · Content Rule Pattern",
                    code: `{
  "source": ["citibank.core.payments"],
  "detail-type": ["TransactionSettled", "ComplianceFlagged"],
  "detail": {
    "amount": [{ "numeric": [">=", 10000] }],
    "alertEligible": [true]
  }
}`
                },
                {
                    step: "02",
                    name: "Channel Pub/Sub Fan-Out",
                    sub: "Parallel delivery across alert channels",
                    service: "Amazon SNS",
                    connector: "Fans out to SMS, Email, and Webhook SQS queues",
                    description: "SNS topic receives matched events and fans them out simultaneously to channel-specific SQS queues with message filter policies.",
                    trigger: "EventBridge rule target",
                    resilience: "Raw message delivery + encryption at rest with AWS KMS keys.",
                    codeLabel: "SNS Filter Policy",
                    code: `{
  "channels": ["SMS", "WEBHOOK"],
  "priority": ["HIGH", "CRITICAL"]
}`
                },
                {
                    step: "03",
                    name: "Buffered Delivery Queues",
                    sub: "Backpressure + Dead-Letter isolation",
                    service: "Amazon SQS + DLQ",
                    connector: "Triggers Lambda Event Source Mapping in batches",
                    description: "Buffers bursty alert traffic so downstream SMS/email providers are never overwhelmed during peak settlement windows.",
                    trigger: "SNS subscription delivery",
                    resilience: "maxReceiveCount = 3 moves poison payloads to DLQ and fires CloudWatch alarms.",
                    codeLabel: "Terraform · Redrive Policy",
                    code: `redrive_policy = jsonencode({
  deadLetterTargetArn = aws_sqs_queue.alerts_dlq.arn
  maxReceiveCount     = 3
})`
                },
                {
                    step: "04",
                    name: "Partial Batch Dispatcher",
                    sub: "Java 17 Lambda Event Source Mapping",
                    service: "AWS Lambda",
                    connector: "Returns only failed messageIds via SQSBatchResponse",
                    description: "Processes batches of up to 10 alert messages concurrently, returning individual item failures rather than failing the entire batch.",
                    trigger: "SQS Event Source Mapping (FunctionResponseTypes: ReportBatchItemFailures)",
                    resilience: "Eliminates duplicate customer SMS/emails on partial downstream provider timeouts.",
                    codeLabel: "Java · ReportBatchItemFailures",
                    code: `List<SQSBatchResponse.BatchItemFailure> failures = new ArrayList<>();
for (SQSEvent.SQSMessage msg : event.getRecords()) {
    try { alertDispatcher.send(msg); }
    catch (Exception ex) {
        failures.add(new SQSBatchResponse.BatchItemFailure(msg.getMessageId()));
    }
}
return new SQSBatchResponse(failures);`
                }
            ]
        },
        recon: {
            badge: "BATCH ORCHESTRATION · S3 + MAP STATE",
            title: "Automated EOD Batch Reconciliation Pipeline",
            highlights: [
                {
                    label: "Event + Schedule Driven",
                    text: "Combines EventBridge cron cutoffs with S3 ObjectCreated events on incoming settlement files."
                },
                {
                    label: "Parallel Chunk Processing",
                    text: "Step Functions Parallel & Map states fan out reconciliation chunks across Lambda workers."
                }
            ],
            nodes: [
                {
                    step: "01",
                    name: "EOD Schedule & File Arrival",
                    sub: "Cron cutoff + S3 ingestion event",
                    service: "EventBridge + S3",
                    connector: "s3:ObjectCreated:* triggers ingestion Lambda",
                    description: "Incoming settlement CSV/JSON files landed in S3 trigger immediate ingestion notifications, while EventBridge Scheduler enforces end-of-day cutoff SLA checks.",
                    trigger: "S3 Event Notification (s3:ObjectCreated:*) & EventBridge Scheduler",
                    resilience: "S3 bucket versioning + KMS server-side encryption protect financial settlement files.",
                    codeLabel: "S3 Event Prefix Filter",
                    code: `prefix: "settlements/eod/"
events: ["s3:ObjectCreated:*"]
target: "IngestionValidationLambda"`
                },
                {
                    step: "02",
                    name: "Manifest Split & Pre-Validation",
                    sub: "Checksum, schema & chunk generation",
                    service: "AWS Lambda",
                    connector: "Outputs batch chunk descriptors to Step Functions",
                    description: "Computes SHA-256 file checksums, validates header/record counts, and partitions large settlement files into bounded chunks so workers never hit the 15-minute Lambda timeout.",
                    trigger: "S3/SQS ingestion trigger",
                    resilience: "Duplicate file protection via DynamoDB conditional write (attribute_not_exists).",
                    codeLabel: "Java · Conditional Idempotency",
                    code: `PutItemRequest req = PutItemRequest.builder()
    .tableName("recon-control")
    .item(manifestItem)
    .conditionExpression("attribute_not_exists(pk)")
    .build();`
                },
                {
                    step: "03",
                    name: "Parallel & Map Reconciliation",
                    sub: "Concurrent ledger cross-verification",
                    service: "Step Functions Map",
                    connector: "Executes chunk workers concurrently with MaxConcurrency",
                    description: "Step Functions Parallel and Map states orchestrate concurrent Java Lambda workers comparing settlement records against internal core banking ledger snapshots.",
                    trigger: "Step Functions Map state iterator",
                    resilience: "MaxConcurrency bounds protect RDS/Aurora connection pools alongside HikariCP/RDS Proxy.",
                    codeLabel: "ASL · Bounded Map State",
                    code: `"ReconcileChunks": {
  "Type": "Map",
  "ItemsPath": "$.chunks",
  "MaxConcurrency": 10,
  "ItemProcessor": {
    "StartAt": "ReconcileChunkLambda",
    "States": { ... }
  }
}`
                },
                {
                    step: "04",
                    name: "Discrepancy Report & Audit Trail",
                    sub: "Exception routing + immutable archive",
                    service: "S3 Audit + DynamoDB",
                    connector: "Archives signed JSON summary & alerts ops on mismatch",
                    description: "Aggregates matched vs. mismatched ledger entries, archives immutable reconciliation reports to S3, and publishes discrepancy events for ops investigation.",
                    trigger: "Step Functions aggregation state",
                    resilience: "100% audit trail persisted in DynamoDB & S3 for regulatory inspection.",
                    codeLabel: "Audit Record Summary",
                    code: `{
  "batchId": "EOD-2026-12-09",
  "matchedCount": 48210,
  "mismatchCount": 3,
  "reportS3Uri": "s3://citi-recon-audit/2026/12/09/summary.json"
}`
                }
            ]
        }
    };

    const archTabs = document.querySelectorAll(".arch-tab");
    const flowContainer = document.getElementById("arch-flow-nodes");
    const highlightsContainer = document.getElementById("arch-highlights");
    const badgeEl = document.getElementById("arch-workflow-badge");
    const titleEl = document.getElementById("arch-workflow-title");

    const inspTag = document.getElementById("inspector-service-tag");
    const inspTitle = document.getElementById("inspector-title");
    const inspDesc = document.getElementById("inspector-desc");
    const inspTrigger = document.getElementById("inspector-trigger");
    const inspResilience = document.getElementById("inspector-resilience");
    const inspCodeLabel = document.getElementById("inspector-code-label");
    const inspCode = document.getElementById("inspector-code");

    let currentArchKey = "settlement";
    let currentNodeIndex = 0;

    function renderInspector(node) {
        inspTag.textContent = node.service;
        inspTitle.textContent = `${node.step}. ${node.name}`;
        inspDesc.textContent = node.description;
        inspTrigger.textContent = node.trigger;
        inspResilience.textContent = node.resilience;
        inspCodeLabel.textContent = node.codeLabel;
        inspCode.textContent = node.code;
    }

    function renderArchitecture(archKey) {
        const arch = ARCHITECTURES[archKey];
        if (!arch) return;
        currentArchKey = archKey;
        currentNodeIndex = 0;

        badgeEl.textContent = arch.badge;
        titleEl.textContent = arch.title;

        flowContainer.innerHTML = "";
        arch.nodes.forEach((node, idx) => {
            const btn = document.createElement("button");
            btn.type = "button";
            btn.className = `flow-node${idx === 0 ? " active" : ""}`;
            btn.setAttribute("role", "listitem");
            btn.innerHTML = `
                <div class="node-left">
                    <span class="node-step">${node.step}</span>
                    <div>
                        <span class="node-name">${node.name}</span>
                        <span class="node-sub">${node.sub}</span>
                    </div>
                </div>
                <span class="node-service">${node.service}</span>
            `;

            btn.addEventListener("click", () => {
                currentNodeIndex = idx;
                flowContainer.querySelectorAll(".flow-node").forEach(n => n.classList.remove("active"));
                btn.classList.add("active");
                renderInspector(node);
            });

            flowContainer.appendChild(btn);

            if (idx < arch.nodes.length - 1) {
                const conn = document.createElement("div");
                conn.className = "flow-connector";
                conn.textContent = node.connector;
                flowContainer.appendChild(conn);
            }
        });

        highlightsContainer.innerHTML = arch.highlights.map(h => `
            <div class="highlight-box">
                <strong>${h.label}</strong>
                <span>${h.text}</span>
            </div>
        `).join("");

        renderInspector(arch.nodes[0]);
    }

    archTabs.forEach(tab => {
        tab.addEventListener("click", () => {
            archTabs.forEach(t => {
                t.classList.remove("active");
                t.setAttribute("aria-selected", "false");
            });
            tab.classList.add("active");
            tab.setAttribute("aria-selected", "true");
            renderArchitecture(tab.dataset.arch);
        });
    });

    renderArchitecture(currentArchKey);

    // 2. Mobile Navigation Drawer
    const hamburger = document.getElementById("hamburger");
    const navLinks = document.getElementById("nav-links");
    const navItems = document.querySelectorAll(".nav-links a");

    if (hamburger && navLinks) {
        hamburger.addEventListener("click", () => {
            const open = navLinks.classList.toggle("open");
            hamburger.setAttribute("aria-expanded", String(open));
        });

        navItems.forEach(link => {
            link.addEventListener("click", () => {
                navLinks.classList.remove("open");
                hamburger.setAttribute("aria-expanded", "false");
            });
        });
    }

    // 3. Scroll Reveal & Active Nav Spy
    const revealEls = document.querySelectorAll(".reveal");
    const sections = document.querySelectorAll("main section[id]");

    const observer = new IntersectionObserver(
        entries => {
            entries.forEach(entry => {
                if (entry.isIntersecting) {
                    entry.target.classList.add("visible");
                    const id = entry.target.getAttribute("id");
                    if (id) {
                        navItems.forEach(a => {
                            a.classList.toggle("active", a.getAttribute("href") === `#${id}`);
                        });
                    }
                }
            });
        },
        { threshold: 0.14, rootMargin: "0px 0px -40px 0px" }
    );

    revealEls.forEach(el => observer.observe(el));
    sections.forEach(sec => observer.observe(sec));

    // 4. Project Filtering
    const filterButtons = document.querySelectorAll(".filter-btn");
    const projectCards = document.querySelectorAll(".project-card");

    filterButtons.forEach(btn => {
        btn.addEventListener("click", () => {
            filterButtons.forEach(b => b.classList.remove("active"));
            btn.classList.add("active");
            const filter = btn.dataset.filter;

            projectCards.forEach(card => {
                const match = filter === "all" || card.dataset.category === filter;
                card.style.display = match ? "flex" : "none";
            });
        });
    });

    // 5. Toast Helper, Copy Email & Mailto Contact Composer
    const toastContainer = document.getElementById("toast-container");

    function showToast(message) {
        const toast = document.createElement("div");
        toast.className = "toast";
        toast.textContent = message;
        toastContainer.appendChild(toast);
        setTimeout(() => toast.remove(), 3500);
    }

    const copyEmailBtn = document.getElementById("copy-email-btn");
    if (copyEmailBtn) {
        copyEmailBtn.addEventListener("click", async () => {
            const email = copyEmailBtn.dataset.copy;
            try {
                await navigator.clipboard.writeText(email);
                showToast(`Copied ${email} to clipboard`);
            } catch {
                showToast(`Email: ${email}`);
            }
        });
    }

    const contactForm = document.getElementById("contact-form");
    if (contactForm) {
        contactForm.addEventListener("submit", e => {
            e.preventDefault();
            const name = document.getElementById("sender-name").value.trim();
            const email = document.getElementById("sender-email").value.trim();
            const message = document.getElementById("sender-message").value.trim();

            if (!name || !email || !message) {
                showToast("Please complete all contact fields.");
                return;
            }

            const subject = encodeURIComponent(`Java AWS Developer Opportunity — Inquiry from ${name}`);
            const body = encodeURIComponent(`From: ${name} (${email})\n\n${message}`);
            window.location.href = `mailto:debayanmondal2001@gmail.com?subject=${subject}&body=${body}`;
            showToast("Opening your email client...");
            contactForm.reset();
        });
    }
});
