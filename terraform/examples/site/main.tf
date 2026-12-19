# An example site: the content table and the three content-lambda functions that
# use it. CI validates it; it is never applied. Copy what you need: the function
# code (zips), domain, CloudFront distribution and Cognito pool are the site's own.

terraform {
  required_version = ">= 1.7"

  required_providers {
    aws = {
      source  = "hashicorp/aws"
      version = ">= 6.37"
    }
  }
}

provider "aws" {
  region = var.region
}

variable "region" {
  description = "The table's and functions' region."
  type        = string
  default     = "us-east-1"
}

variable "site" {
  description = "Names the resources, and is the store's prefix (CONTENT_PREFIX)."
  type        = string
  default     = "blog"
}

variable "admin_zip" {
  description = "The admin API bundle (createAdminHandler)."
  type        = string
  default     = "build/admin.zip"
}

variable "publish_zip" {
  description = "The publish runner bundle (createPublishRunner)."
  type        = string
  default     = "build/publish.zip"
}

variable "redirects_zip" {
  description = "The redirect lookup bundle (createRedirectHandler)."
  type        = string
  default     = "build/redirects.zip"
}

variable "jwt_issuer" {
  description = "The admin API's token issuer, such as a Cognito user pool's https://cognito-idp.<region>.amazonaws.com/<pool id>."
  type        = string
  default     = "https://cognito-idp.us-east-1.amazonaws.com/us-east-1_EXAMPLE"
}

variable "jwt_audience" {
  description = "The admin app's client ids."
  type        = list(string)
  default     = ["example-client-id"]
}

variable "admin_origins" {
  description = "The admin app's origins, allowed to call the admin API from a browser."
  type        = list(string)
  default     = ["https://admin.example.com"]
}

variable "publish_reserved_concurrency" {
  description = "Keeps publish runs from overlapping. An account still at the default Lambda concurrency limit of 10 can't reserve any: set null there."
  type        = number
  default     = 1

  # 0 would throttle every run, and with retries off scheduled items would
  # silently stop publishing.
  validation {
    condition     = var.publish_reserved_concurrency == null || coalesce(var.publish_reserved_concurrency, 1) >= 1
    error_message = "publish_reserved_concurrency must be null (unreserved) or at least 1."
  }
}

variable "distribution_arn" {
  description = "The site's CloudFront distribution, which reaches the redirect lookup through Origin Access Control."
  type        = string
  default     = "arn:aws:cloudfront::123456789012:distribution/EEXAMPLE"
}

module "content" {
  source = "../../content-table"

  # One table per site, so the policies need no prefix condition (see the
  # module README before setting `prefix`).
  name = "${var.site}-content"
}

# Lambda roles: each gets the logging basics and its own table policy.

data "aws_iam_policy_document" "lambda_assume" {
  statement {
    actions = ["sts:AssumeRole"]
    principals {
      type        = "Service"
      identifiers = ["lambda.amazonaws.com"]
    }
  }
}

locals {
  functions = {
    admin     = { zip = var.admin_zip, policy = module.content.editor_policy_json, timeout = 10 }
    publish   = { zip = var.publish_zip, policy = module.content.publish_runner_policy_json, timeout = 60 }
    redirects = { zip = var.redirects_zip, policy = module.content.redirect_lookup_policy_json, timeout = 5 }
  }
}

resource "aws_iam_role" "fn" {
  for_each           = local.functions
  name               = "${var.site}-content-${each.key}"
  assume_role_policy = data.aws_iam_policy_document.lambda_assume.json
}

resource "aws_iam_role_policy_attachment" "logs" {
  for_each   = local.functions
  role       = aws_iam_role.fn[each.key].name
  policy_arn = "arn:aws:iam::aws:policy/service-role/AWSLambdaBasicExecutionRole"
}

resource "aws_iam_role_policy" "table" {
  for_each = local.functions
  name     = "content-table"
  role     = aws_iam_role.fn[each.key].id
  policy   = each.value.policy
}

resource "aws_lambda_function" "fn" {
  for_each         = local.functions
  function_name    = "${var.site}-content-${each.key}"
  role             = aws_iam_role.fn[each.key].arn
  filename         = each.value.zip
  source_code_hash = fileexists(each.value.zip) ? filebase64sha256(each.value.zip) : null
  handler          = "index.handler"
  runtime          = "nodejs22.x"
  architectures    = ["arm64"]
  timeout          = each.value.timeout

  # One runner at a time: overlapping runs are safe but race each other. -1 is
  # unreserved.
  reserved_concurrent_executions = each.key == "publish" ? coalesce(var.publish_reserved_concurrency, -1) : -1

  environment {
    # The handlers build their store from these: createContentStore({ tableName, prefix }).
    variables = { TABLE_NAME = module.content.table_name, CONTENT_PREFIX = var.site }
  }
}

# Scheduled publishing: EventBridge Scheduler invokes the runner every minute.

data "aws_iam_policy_document" "scheduler_assume" {
  statement {
    actions = ["sts:AssumeRole"]
    principals {
      type        = "Service"
      identifiers = ["scheduler.amazonaws.com"]
    }
  }
}

data "aws_iam_policy_document" "scheduler_invoke" {
  statement {
    actions   = ["lambda:InvokeFunction"]
    resources = [aws_lambda_function.fn["publish"].arn]
  }
}

resource "aws_iam_role" "scheduler" {
  name               = "${var.site}-content-scheduler"
  assume_role_policy = data.aws_iam_policy_document.scheduler_assume.json
}

resource "aws_iam_role_policy" "scheduler" {
  name   = "invoke-publish-runner"
  role   = aws_iam_role.scheduler.id
  policy = data.aws_iam_policy_document.scheduler_invoke.json
}

resource "aws_scheduler_schedule" "publish" {
  name                = "${var.site}-content-publish"
  schedule_expression = "rate(1 minute)"

  flexible_time_window {
    mode = "OFF"
  }

  target {
    arn      = aws_lambda_function.fn["publish"].arn
    role_arn = aws_iam_role.scheduler.arn

    # The next run picks up anything a failed one missed.
    retry_policy {
      maximum_retry_attempts = 0
    }
  }
}

# Scheduler invokes the runner asynchronously, so Lambda would otherwise retry a
# failed run twice and hold queued events for hours. The next run is a minute away.
resource "aws_lambda_function_event_invoke_config" "publish" {
  function_name                = aws_lambda_function.fn["publish"].function_name
  maximum_retry_attempts       = 0
  maximum_event_age_in_seconds = 60
}

# Admin API: an HTTP API with a JWT authorizer in front of the admin handler.

# With CORS configured, API Gateway answers a browser's preflight itself: the
# OPTIONS request carries no token, so the JWT authorizer would refuse it.
resource "aws_apigatewayv2_api" "admin" {
  name          = "${var.site}-content-admin"
  protocol_type = "HTTP"

  cors_configuration {
    allow_origins = var.admin_origins
    allow_methods = ["DELETE", "GET", "PATCH", "POST", "PUT"]
    allow_headers = ["authorization", "content-type", "if-match"]
    max_age       = 600
  }
}

resource "aws_apigatewayv2_authorizer" "admin" {
  api_id           = aws_apigatewayv2_api.admin.id
  name             = "jwt"
  authorizer_type  = "JWT"
  identity_sources = ["$request.header.Authorization"]

  jwt_configuration {
    issuer   = var.jwt_issuer
    audience = var.jwt_audience
  }
}

resource "aws_apigatewayv2_integration" "admin" {
  api_id                 = aws_apigatewayv2_api.admin.id
  integration_type       = "AWS_PROXY"
  integration_uri        = aws_lambda_function.fn["admin"].invoke_arn
  payload_format_version = "2.0"
}

resource "aws_apigatewayv2_route" "admin" {
  api_id             = aws_apigatewayv2_api.admin.id
  route_key          = "ANY /{proxy+}"
  target             = "integrations/${aws_apigatewayv2_integration.admin.id}"
  authorization_type = "JWT"
  authorizer_id      = aws_apigatewayv2_authorizer.admin.id
}

resource "aws_apigatewayv2_stage" "admin" {
  api_id      = aws_apigatewayv2_api.admin.id
  name        = "$default"
  auto_deploy = true
}

resource "aws_lambda_permission" "admin" {
  statement_id  = "AllowAdminApi"
  action        = "lambda:InvokeFunction"
  function_name = aws_lambda_function.fn["admin"].function_name
  principal     = "apigateway.amazonaws.com"
  source_arn    = "${aws_apigatewayv2_api.admin.execution_arn}/*/*"
}

# Redirect lookup: a function URL only CloudFront can call, through Origin
# Access Control. Add it to the site's distribution as an origin with this OAC.

resource "aws_lambda_function_url" "redirects" {
  function_name      = aws_lambda_function.fn["redirects"].function_name
  authorization_type = "AWS_IAM"
}

resource "aws_cloudfront_origin_access_control" "redirects" {
  name                              = "${var.site}-content-redirects"
  origin_access_control_origin_type = "lambda"
  signing_behavior                  = "always"
  signing_protocol                  = "sigv4"
}

resource "aws_lambda_permission" "redirects_url" {
  statement_id           = "AllowCloudFrontFunctionUrl"
  action                 = "lambda:InvokeFunctionUrl"
  function_name          = aws_lambda_function.fn["redirects"].function_name
  principal              = "cloudfront.amazonaws.com"
  source_arn             = var.distribution_arn
  function_url_auth_type = "AWS_IAM"
}

resource "aws_lambda_permission" "redirects_invoke" {
  statement_id  = "AllowCloudFrontInvoke"
  action        = "lambda:InvokeFunction"
  function_name = aws_lambda_function.fn["redirects"].function_name
  principal     = "cloudfront.amazonaws.com"
  source_arn    = var.distribution_arn
}

output "admin_api_url" {
  description = "The admin API's base URL."
  value       = aws_apigatewayv2_stage.admin.invoke_url
}

output "redirects_origin_domain" {
  description = "The redirect lookup's function URL host, for the distribution's origin."
  value       = trimsuffix(trimprefix(aws_lambda_function_url.redirects.function_url, "https://"), "/")
}

output "redirects_origin_access_control_id" {
  description = "The OAC to give that origin."
  value       = aws_cloudfront_origin_access_control.redirects.id
}
