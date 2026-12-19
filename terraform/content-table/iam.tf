# Least-privilege policies for the processes the library implies. Each is JSON for
# the host to attach to its own role (aws_iam_role_policy, or a managed policy);
# the module creates no roles. The action lists match the package READMEs'
# permission sections (content-lambda's for the runner and the redirect lookup).
#
# Built with jsonencode rather than aws_iam_policy_document so they need no
# provider call: terraform test checks them with a mock provider.

locals {
  table_arn = aws_dynamodb_table.this.arn
  index_arn = "${aws_dynamodb_table.this.arn}/index/${var.key_names.gsi1}"

  # Every key and index partition the store writes starts with `<prefix>#`.
  leading_keys = var.prefix == null ? {} : {
    Condition = {
      "ForAllValues:StringLike" = { "dynamodb:LeadingKeys" = ["${var.prefix}#*"] }
    }
  }

  read_table_actions  = ["dynamodb:BatchGetItem", "dynamodb:GetItem", "dynamodb:Query"]
  write_table_actions = ["dynamodb:ConditionCheckItem", "dynamodb:DeleteItem", "dynamodb:PutItem", "dynamodb:UpdateItem"]

  # A public site rendering pages and following redirects.
  reader_statements = [
    merge({ Sid = "ReadTable", Effect = "Allow", Action = local.read_table_actions, Resource = local.table_arn }, local.leading_keys),
    merge({ Sid = "QueryIndex", Effect = "Allow", Action = ["dynamodb:Query"], Resource = local.index_arn }, local.leading_keys),
  ]

  # The admin API (content-lambda createAdminHandler) or any other writer.
  editor_statements = [
    merge({ Sid = "ReadWriteTable", Effect = "Allow", Action = sort(concat(local.read_table_actions, local.write_table_actions)), Resource = local.table_arn }, local.leading_keys),
    merge({ Sid = "QueryIndex", Effect = "Allow", Action = ["dynamodb:Query"], Resource = local.index_arn }, local.leading_keys),
  ]

  # createPublishRunner: finds due items on the index and publishes them with
  # PutItem (term memberships are rewritten as PutItem in a transaction). GetItem
  # is for reading each item back for a `published` handler.
  publish_runner_statements = [
    merge({ Sid = "PublishItems", Effect = "Allow", Action = ["dynamodb:GetItem", "dynamodb:PutItem"], Resource = local.table_arn }, local.leading_keys),
    merge({ Sid = "FindDueItems", Effect = "Allow", Action = ["dynamodb:Query"], Resource = local.index_arn }, local.leading_keys),
  ]

  # createRedirectHandler: reads redirects, slug claims and items by key only.
  redirect_lookup_statements = [
    merge({ Sid = "LookUpItems", Effect = "Allow", Action = ["dynamodb:GetItem"], Resource = local.table_arn }, local.leading_keys),
  ]
}
