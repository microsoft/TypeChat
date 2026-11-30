# MultiSchema

This application demonstrates a simple way to write a **super-app** that automatically routes user requests to child apps. 

The router sends the classification schema and the current list of registered agents
in one system message. The user's request stays in its own message and is passed
unchanged to the selected app.

In this example, the child apps are existing TypeChat chat examples:

* CoffeeShop
* Restaurant
* Calendar
* Sentiment
* Math
* Plugins
* HealthData

## Target Models

Works with GPT-3.5 Turbo and GPT-4.

Sub-apps like HealthData and Plugins work best with GPT-4.

# Usage

Example prompts can be found in [`input.txt`](input.txt).
